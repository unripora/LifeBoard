//! 插件运行时装配（Phase 4.2/4.3）。
//!
//! 把「引擎 + `ctx.*` 分发器 + 包模块图」拼成一个可调用的插件实例：
//! 宿主函数注册 → 模块装载 → 入口执行 → 业务调用（带异步泵）。
//!
//! 结构与 Kotlin `JsPluginRuntime` 对齐：单线程持有、`<pending>` 表示等宿主 I/O、
//! Promise 落地后必须立刻推进 job queue。

use crate::plugins::ctx::{is_async, AsyncCompletion, AsyncHost, AsyncQueue, CtxBackend, CtxDispatcher, CTX_FUNCTIONS};
use crate::plugins::engine::{InterruptHandle, JsEngine};
use crate::plugins::lifecycle::PluginRuntimePolicy;
use crate::plugins::package::PluginPackage;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 一次业务调用最多推进的轮次，防止宿主永远不回调时无限循环。
const MAX_PUMP_ROUNDS: usize = 10_000;

/// 宿主异步结果等待切片：配合取消标记，保证关闭时能及时退出。
const HOST_WAIT_SLICE: Duration = Duration::from_millis(50);

/// 单次业务调用等待宿主异步结果的上限（`ctx.ws.connect` 15s 握手留足余量）。
const HOST_ASYNC_TIMEOUT: Duration = Duration::from_secs(60);

/// 一个已加载的插件运行时。
pub struct PluginRuntime {
    plugin_id: String,
    entry: String,
    exports: Vec<String>,
    policy: PluginRuntimePolicy,
    engine: JsEngine,
    /// 跨线程中断句柄：宿主超时看门狗用它请求解释器退出同步死循环。
    interrupt: InterruptHandle,
    async_queue: AsyncQueue,
    cancel: Arc<AtomicBool>,
}

impl PluginRuntime {
    /// 装载插件：注册 `ctx.*` → 设置模块 → 执行入口。
    pub fn start(
        package: &PluginPackage,
        backend: Box<dyn CtxBackend>,
        async_host: Option<Box<dyn AsyncHost>>,
        policy: PluginRuntimePolicy,
    ) -> Result<Self, String> {
        let mut dispatcher = CtxDispatcher::new(package.manifest.id.clone(), backend)
            // 白名单同时服务于页面取数与「从网页同步登录态」：插件只能碰自己声明的域
            .with_allowlist(package.manifest.http_allowlist.clone())
            .with_datasets(
                package.manifest.datasets.clone(),
                package.manifest.consumes.clone(),
            );
        let supports_ech = async_host.as_ref().is_some_and(|host| host.supports_ech());
        if let Some(host) = async_host {
            dispatcher = dispatcher.with_async_host(host);
        }
        let async_queue = dispatcher.async_queue();

        let mut engine = JsEngine::new()?;
        engine.register_host_functions(&CTX_FUNCTIONS, move |name, args| {
            if let Some(result) = dispatcher.invoke(name, args) {
                return match result {
                    Ok(value) => value,
                    Err(error) => format!("<error:{error}>"),
                };
            }
            match dispatcher.start_async(name, args) {
                Ok(marker) => marker,
                Err(error) => format!("<error:{error}>"),
            }
        })?;
        // 先注册再设模块：set_modules 会重建上下文并重新安装宿主函数
        engine.set_modules(&package.modules)?;
        if supports_ech {
            engine.evaluate("Object.defineProperty(ctx.http, 'supportsEch', {value:true}); void 0", "lifeboard:http")?;
        }
        let exports = engine.evaluate_module(&package.manifest.entry)?;
        let interrupt = engine.interrupt_handle();
        let runtime = Self {
            plugin_id: package.manifest.id.clone(),
            entry: package.manifest.entry.clone(),
            exports,
            policy,
            engine,
            interrupt,
            async_queue,
            cancel: Arc::new(AtomicBool::new(false)),
        };
        runtime.pump();
        Ok(runtime)
    }

    /// 取消标记：宿主关闭插件时置位，让正在等待异步结果的调用尽快退出。
    pub fn cancel_handle(&self) -> Arc<AtomicBool> {
        self.cancel.clone()
    }

    /// 跨线程中断句柄；调用方必须保证在运行时销毁前停止使用。
    pub fn interrupt_handle(&self) -> InterruptHandle {
        self.interrupt.clone()
    }

    pub fn plugin_id(&self) -> &str {
        &self.plugin_id
    }

    pub fn exports(&self) -> &[String] {
        &self.exports
    }

    pub fn has_export(&self, name: &str) -> bool {
        self.exports.iter().any(|item| item == name)
    }

    pub fn policy(&self) -> &PluginRuntimePolicy {
        &self.policy
    }

    pub fn set_policy(&mut self, policy: PluginRuntimePolicy) {
        self.policy = policy;
    }

    /// 落地已完成的宿主异步结果并推进 job queue；返回落地的条数。
    pub fn pump(&self) -> usize {
        let completions = self.async_queue.drain();
        if completions.is_empty() {
            return 0;
        }
        let count = completions.len();
        for item in completions {
            let _ = self
                .engine
                .resolve_promise(&item.token, &item.result_json, item.error.as_deref());
        }
        self.engine.drain_jobs();
        count
    }

    /// 调用插件导出的函数。
    ///
    /// `call_key` 用于在多次重入之间复用同一个 Promise（插件内部 await 宿主 I/O 时
    /// C 侧会返回 `<pending>`）。返回值为 JSON 文本。
    pub fn call(&self, function: &str, args_json: &str, call_key: &str) -> Result<String, String> {
        self.call_cancellable(function, args_json, call_key, None)
    }

    /// 可取消的调用：`call_cancel` 置位后尽快退出等待，只影响本次调用。
    pub fn call_cancellable(
        &self,
        function: &str,
        args_json: &str,
        call_key: &str,
        call_cancel: Option<&AtomicBool>,
    ) -> Result<String, String> {
        for _ in 0..MAX_PUMP_ROUNDS {
            if call_cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                return Err(format!("插件 {function} 调用已超时取消"));
            }
            let output = self
                .engine
                .call_function(&self.entry, function, args_json, call_key)?;
            if output != "<pending>" {
                return Ok(output);
            }
            if self.pump() > 0 {
                continue;
            }
            // 宿主的 I/O 在别的线程完成：这里休眠等待，避免「还没 push 就被判空」
            let started = Instant::now();
            loop {
                if self.cancel.load(Ordering::Relaxed) {
                    return Err("插件运行时正在关闭".to_string());
                }
                if call_cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                    return Err(format!("插件 {function} 调用已超时取消"));
                }
                if started.elapsed() >= HOST_ASYNC_TIMEOUT {
                    return Err(format!(
                        "插件 {function} 等待宿主异步结果超时（{} 秒）",
                        HOST_ASYNC_TIMEOUT.as_secs()
                    ));
                }
                self.async_queue.wait(HOST_WAIT_SLICE);
                if self.pump() > 0 {
                    break;
                }
            }
        }
        Err(format!("插件 {function} 执行轮次超过上限"))
    }

    /// 卸载钩子：尽力执行 `onUnload`，失败只返回原因、不阻断回收。
    pub fn unload(&self) -> Result<(), String> {
        if !self.has_export("onUnload") {
            return Ok(());
        }
        self.call("onUnload", "[]", &format!("{}#onUnload", self.plugin_id))
            .map(|_| ())
    }

    /// 直接执行一段脚本（诊断与测试用）。
    ///
    /// 脚本只执行一次，随后推进一次微任务队列；返回值是这次执行的结果。
    /// 需要等 Promise 时，脚本应把结果写进全局变量，再单独读该变量，
    /// 不能靠重复执行脚本（会重复产生副作用）。
    pub fn evaluate(&self, code: &str) -> Result<String, String> {
        let output = self.engine.evaluate(code, "lifeboard:probe")?;
        self.pump();
        Ok(output)
    }

    /// 是否有函数名属于异步分组（供调用方提示）。
    pub fn is_async_function(name: &str) -> bool {
        is_async(name)
    }
}

/// 一个把结果立即排入队列的异步宿主，仅用于契约测试与离线回归。
pub struct ImmediateAsyncHost {
    responder: Box<dyn Fn(&str, &str) -> Result<String, String>>,
}

impl ImmediateAsyncHost {
    pub fn new(responder: impl Fn(&str, &str) -> Result<String, String> + 'static) -> Self {
        Self {
            responder: Box::new(responder),
        }
    }
}

impl AsyncHost for ImmediateAsyncHost {
    fn start(
        &self,
        name: &str,
        args_json: &str,
        token: String,
        queue: AsyncQueue,
    ) -> Result<(), String> {
        let completion = match (self.responder)(name, args_json) {
            Ok(result_json) => AsyncCompletion {
                token,
                result_json,
                error: None,
            },
            Err(error) => AsyncCompletion {
                token,
                result_json: "null".to_string(),
                error: Some(error),
            },
        };
        queue.push(completion);
        Ok(())
    }
}

/// 不装配任何宿主动作的最小后端；用于只验证模块图与 `ctx` 纯本地能力的场景。
pub struct OfflineBackend {
    pub root: std::path::PathBuf,
}

impl OfflineBackend {
    pub fn new(root: impl Into<std::path::PathBuf>) -> Self {
        Self { root: root.into() }
    }
}

impl CtxBackend for OfflineBackend {
    fn files_root(&self) -> Option<std::path::PathBuf> {
        Some(self.root.clone())
    }

    fn log(&self, level: &str, plugin_id: &str, message: &str) {
        eprintln!("[plugin:{plugin_id}:{level}] {message}");
    }
}

/// 测试与诊断用：把后端包一层，记录日志但默认不装配网络。
pub fn offline_runtime(
    package: &PluginPackage,
    root: impl Into<std::path::PathBuf>,
) -> Result<PluginRuntime, String> {
    PluginRuntime::start(
        package,
        Box::new(OfflineBackend::new(root)),
        None,
        PluginRuntimePolicy::declared(package.manifest.lifecycle),
    )
}

/// 共享的日志缓冲（测试用）。
#[derive(Default)]
pub struct LogBuffer(pub Mutex<Vec<String>>);

impl LogBuffer {
    pub fn push(&self, line: impl Into<String>) {
        match self.0.lock() {
            Ok(mut guard) => guard.push(line.into()),
            Err(poisoned) => poisoned.into_inner().push(line.into()),
        }
    }

    pub fn lines(&self) -> Vec<String> {
        match self.0.lock() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::lifecycle::PluginLifecycle;
    use crate::plugins::package::PluginManifest;
    use base64::Engine as _;
    use serde_json::json;
    use std::sync::Arc;

    /// 测试后端：日志、凭据、文件都在内存/临时目录里，网络由参数决定。
    struct TestBackend {
        root: std::path::PathBuf,
        logs: Arc<LogBuffer>,
        store: Mutex<Vec<(String, String)>>,
    }

    impl CtxBackend for TestBackend {
        fn credentials_get(&self, slot: &str) -> Result<Option<String>, String> {
            Ok(match self.store.lock() {
                Ok(guard) => guard.iter().find(|(key, _)| key == slot).map(|(_, v)| v.clone()),
                Err(poisoned) => poisoned
                    .into_inner()
                    .iter()
                    .find(|(key, _)| key == slot)
                    .map(|(_, v)| v.clone()),
            })
        }

        fn credentials_set(&self, slot: &str, value: Option<&str>) -> Result<(), String> {
            let mut guard = match self.store.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard.retain(|(key, _)| key != slot);
            if let Some(value) = value {
                guard.push((slot.to_string(), value.to_string()));
            }
            Ok(())
        }

        fn credentials_clear(&self) -> Result<(), String> {
            match self.store.lock() {
                Ok(mut guard) => guard.clear(),
                Err(poisoned) => poisoned.into_inner().clear(),
            }
            Ok(())
        }

        fn files_root(&self) -> Option<std::path::PathBuf> {
            Some(self.root.clone())
        }

        fn log(&self, level: &str, _plugin_id: &str, message: &str) {
            self.logs.push(format!("{level}:{message}"));
        }
    }

    fn package(entry_source: &str) -> PluginPackage {
        let manifest = PluginManifest::parse(
            r#"{"id":"com.lifeboard.plugin.test","name":"t","version":"1.0.0","entry":"main.js","lifecycle":"onDemand"}"#,
        )
        .unwrap();
        PluginPackage {
            manifest,
            modules: vec![("main.js".to_string(), entry_source.to_string())],
            content_hash: String::new(),
            manifest_digest: String::new(),
            manifest_json: String::new(),
            logo_data_uri: None,
        }
    }

    fn temp_root(name: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("lb-runtime-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        root
    }

    #[test]
    fn 真实引擎执行同步宿主函数与本地编解码() {
        let logs = Arc::new(LogBuffer::default());
        let root = temp_root("sync");
        let backend = TestBackend {
            root: root.clone(),
            logs: logs.clone(),
            store: Mutex::new(Vec::new()),
        };
        let pkg = package(
            "export function run(){ \
                ctx.log.i('t','hello'); \
                ctx.credentials.put('token','abc'); \
                ctx.files.write('a.txt','data'); \
                return { \
                    id: ctx.pluginId(), \
                    token: ctx.credentials.get('token'), \
                    file: ctx.files.read('a.txt'), \
                    b64: ctx.codec.base64Encode(ctx.codec.utf8Encode('AA')) \
                }; \
            }",
        );
        let runtime = PluginRuntime::start(
            &pkg,
            Box::new(backend),
            None,
            PluginRuntimePolicy::declared(PluginLifecycle::OnDemand),
        )
        .expect("加载失败");
        assert!(runtime.has_export("run"));
        let output = runtime.call("run", "[]", "test#run").unwrap();
        let value: serde_json::Value = serde_json::from_str(&output).unwrap();
        assert_eq!(value["id"], "com.lifeboard.plugin.test");
        assert_eq!(value["token"], "abc");
        assert_eq!(value["file"], "data");
        assert_eq!(
            value["b64"],
            base64::engine::general_purpose::STANDARD.encode("AA")
        );
        assert!(logs.lines().iter().any(|line| line.contains("hello")));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn 异步宿主结果经_pump_落地后_await_取到值() {
        let logs = Arc::new(LogBuffer::default());
        let backend = TestBackend {
            root: temp_root("async"),
            logs,
            store: Mutex::new(Vec::new()),
        };
        let host = ImmediateAsyncHost::new(|name, args| {
            assert_eq!(name, "ctx.http.get");
            assert!(args.contains("https://example.com/data"));
            Ok(json!({ "status": 200, "ok": true, "body": "{\"v\":7}", "json": { "v": 7 } })
                .to_string())
        });
        let pkg = package(
            "export async function fetchValue(){ \
                const res = await ctx.http.get('https://example.com/data'); \
                return res.json.v; \
            }",
        );
        let runtime = PluginRuntime::start(
            &pkg,
            Box::new(backend),
            Some(Box::new(host)),
            PluginRuntimePolicy::declared(PluginLifecycle::OnDemand),
        )
        .expect("加载失败");
        assert_eq!(runtime.call("fetchValue", "[]", "t#f").unwrap(), "7");
    }

    /// 只接受请求、永远不回调结果的异步宿主：用于验证等待宿主 I/O 时能被取消。
    struct SilentAsyncHost;

    impl AsyncHost for SilentAsyncHost {
        fn start(
            &self,
            _name: &str,
            _args_json: &str,
            _token: String,
            _queue: AsyncQueue,
        ) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn 超时取消只失败本次调用_运行时仍可继续使用() {
        let backend = TestBackend {
            root: temp_root("cancel"),
            logs: Arc::new(LogBuffer::default()),
            store: Mutex::new(Vec::new()),
        };
        let pkg = package(
            "export async function waitHost(){ await ctx.http.get('https://example.com/never'); return 1; } \
             export function ping(){ return 'alive'; }",
        );
        let runtime = PluginRuntime::start(
            &pkg,
            Box::new(backend),
            Some(Box::new(SilentAsyncHost)),
            PluginRuntimePolicy::declared(PluginLifecycle::OnDemand),
        )
        .expect("加载失败");
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_flag = cancel.clone();
        let helper = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(80));
            cancel_flag.store(true, Ordering::SeqCst);
        });
        let error = runtime
            .call_cancellable("waitHost", "[]", "t#wait", Some(&cancel))
            .unwrap_err();
        helper.join().unwrap();
        assert!(error.contains("超时取消"), "实际错误：{error}");
        // 本次调用超时不应 poison 运行时：下一次普通调用照常返回
        assert_eq!(runtime.call("ping", "[]", "t#ping").unwrap(), "\"alive\"");
    }

    #[test]
    fn 未装配异步宿主时_http_调用明确失败() {
        let backend = TestBackend {
            root: temp_root("noasync"),
            logs: Arc::new(LogBuffer::default()),
            store: Mutex::new(Vec::new()),
        };
        let pkg = package("export function go(){ return ctx.http.get('https://x'); }");
        let runtime = PluginRuntime::start(
            &pkg,
            Box::new(backend),
            None,
            PluginRuntimePolicy::declared(PluginLifecycle::OnDemand),
        )
        .expect("加载失败");
        let error = runtime.call("go", "[]", "t#g").unwrap_err();
        assert!(error.contains("未装配异步宿主"), "实际：{error}");
    }

    #[test]
    fn 诊断执行脚本只跑一次() {
        let backend = OfflineBackend::new(temp_root("evalonce"));
        let pkg = package("export function noop(){ return 1; }");
        let runtime = PluginRuntime::start(
            &pkg,
            Box::new(backend),
            None,
            PluginRuntimePolicy::declared(PluginLifecycle::OnDemand),
        )
        .expect("加载失败");
        let first = runtime
            .evaluate("globalThis.__n = (globalThis.__n || 0) + 1; globalThis.__n")
            .unwrap();
        assert_eq!(first, "1", "脚本被重复执行");
        assert_eq!(runtime.evaluate("globalThis.__n").unwrap(), "1");
    }

    #[test]
    fn 入口模块语法错误在装载期暴露() {
        let backend = OfflineBackend::new(temp_root("syntax"));
        let pkg = package("export function broken( { ");
        let error = PluginRuntime::start(
            &pkg,
            Box::new(backend),
            None,
            PluginRuntimePolicy::declared(PluginLifecycle::OnDemand),
        )
        .err()
        .expect("应当加载失败");
        assert!(!error.is_empty());
    }

    fn repo_plugins_dir() -> std::path::PathBuf {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../js-plugins")
    }

    #[test]
    fn 真实插件包离线装载并暴露契约导出() {
        let root = repo_plugins_dir();
        let cases: [(&str, &[&str]); 2] = [
            (
                "dsh",
                &[
                    "authState",
                    "detailUi",
                    "fetch",
                    "health",
                    "login",
                    "logout",
                    "onAction",
                    "sessionEvent",
                    "sessionStart",
                    "sessionStop",
                ],
            ),
            (
                "mihealth",
                &["authState", "detailUi", "fetch", "health", "login", "logout", "onAction"],
            ),
        ];
        let mut covered = 0;
        for (dir, expected) in cases {
            let path = root.join(dir);
            if !path.join("manifest.json").is_file() {
                continue;
            }
            let package = crate::plugins::package::load(&path)
                .unwrap_or_else(|error| panic!("{dir} 读取失败：{error}"));
            assert_eq!(package.content_hash.len(), 64, "{dir} 内容哈希长度不对");
            assert!(!package.modules.is_empty(), "{dir} 没有 JS 模块");
            let runtime = offline_runtime(&package, temp_root(dir))
                .unwrap_or_else(|error| panic!("{dir} 装载失败：{error}"));
            for name in expected {
                assert!(runtime.has_export(name), "{dir} 缺少导出 {name}");
            }
            covered += 1;
        }
        assert!(covered >= 1, "仓库内应至少有一个真实插件目录");
    }

    #[test]
    fn 真实插件离线业务路径可调用() {
        let root = repo_plugins_dir();
        let dsh = root.join("dsh");
        if dsh.join("manifest.json").is_file() {
            let package = crate::plugins::package::load(&dsh).unwrap();
            let runtime = offline_runtime(&package, temp_root("dsh-call")).unwrap();
            // health 是纯函数，不依赖网络与凭据，适合作为离线回归入口
            let output = runtime.call("health", "[]", "dsh#health").unwrap();
            assert!(output.contains("healthy"), "dsh health 实际：{output}");
        }
        let mi = root.join("mihealth");
        if mi.join("manifest.json").is_file() {
            let package = crate::plugins::package::load(&mi).unwrap();
            let runtime = offline_runtime(&package, temp_root("mi-call")).unwrap();
            // 未登录时 authState 必须稳定返回 loggedOut，而不是抛异常
            let output = runtime.call("authState", "[]", "mi#auth").unwrap();
            assert!(output.contains("loggedOut"), "mihealth authState 实际：{output}");
        }
    }

    /// 声明支持加密解析的宿主替身：只改能力标志，其余按 ImmediateAsyncHost 立即完成。
    struct DohHost(ImmediateAsyncHost);

    impl AsyncHost for DohHost {
        fn start(
            &self,
            name: &str,
            args_json: &str,
            token: String,
            queue: AsyncQueue,
        ) -> Result<(), String> {
            self.0.start(name, args_json, token, queue)
        }

        fn supports_ech(&self) -> bool {
            true
        }
    }

    #[test]
    fn 能力标志随宿主声明写入_ctx_http() {
        let backend = TestBackend {
            root: temp_root("doh-flag"),
            logs: Arc::new(LogBuffer::default()),
            store: Mutex::new(Vec::new()),
        };
        let pkg = package("export function check(){ return ctx.http.supportsEch === true; }");
        // 未声明的宿主读不到标志，插件据此隐藏入口而不是发出必然失败的请求
        let plain = PluginRuntime::start(
            &pkg,
            Box::new(backend),
            Some(Box::new(ImmediateAsyncHost::new(|_, _| Ok("null".into())))),
            PluginRuntimePolicy::declared(PluginLifecycle::OnDemand),
        )
        .expect("加载失败");
        assert_eq!(plain.call("check", "[]", "t#a").unwrap(), "false");

        let backend = TestBackend {
            root: temp_root("doh-flag-2"),
            logs: Arc::new(LogBuffer::default()),
            store: Mutex::new(Vec::new()),
        };
        let doh = PluginRuntime::start(
            &pkg,
            Box::new(backend),
            Some(Box::new(DohHost(ImmediateAsyncHost::new(|_, _| Ok("null".into()))))),
            PluginRuntimePolicy::declared(PluginLifecycle::OnDemand),
        )
        .expect("加载失败");
        assert_eq!(doh.call("check", "[]", "t#b").unwrap(), "true");
    }

    #[test]
    fn 打包后的_jsplugin_可被读取() {
        let root = repo_plugins_dir();
        let package_path = root.join("com.lifeboard.plugin.dsh.jsplugin");
        if !package_path.is_file() {
            return;
        }
        let package = crate::plugins::package::load(&package_path)
            .unwrap_or_else(|error| panic!("ZIP 读取失败：{error}"));
        assert_eq!(package.manifest.id, "com.lifeboard.plugin.dsh");
        assert!(!package.modules.is_empty());
    }
}
