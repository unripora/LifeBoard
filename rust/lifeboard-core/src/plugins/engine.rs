//! QuickJS 宿主（Phase 4.1/4.2）。
//!
//! 只封装 `js-engine` C 桥的必需集合：创建、执行、模块装载、宿主函数注册、
//! Promise 落地与函数调用。错误在 C 侧被编码为 `<error:...>` 字符串，
//! 这里统一转成 `Result::Err`，避免调用方到处做前缀判断。

#![allow(clippy::missing_safety_doc)]

#[cfg(windows)]
pub use windows_impl::{InterruptHandle, JsEngine};

#[cfg(not(windows))]
pub use stub_impl::{InterruptHandle, JsEngine};

#[cfg(windows)]
mod windows_impl {
    use libloading::Library;
    use std::ffi::{c_char, c_void, CStr, CString};
    use std::marker::PhantomData;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    type CreateFn = unsafe extern "C" fn() -> i64;
    type DestroyFn = unsafe extern "C" fn(i64);
    type EvaluateFn = unsafe extern "C" fn(i64, *const c_char, *const c_char) -> *mut c_char;
    type FreeStringFn = unsafe extern "C" fn(*mut c_char);
    type SetModulesFn = unsafe extern "C" fn(i64, *const c_char, *const c_char);
    type EvaluateModuleFn = unsafe extern "C" fn(i64, *const c_char) -> *mut c_char;
    type HostCallbackFn =
        unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> *mut c_char;
    type RegisterHostFn = unsafe extern "C" fn(
        i64,
        *const c_char,
        HostCallbackFn,
        *mut c_void,
    );
    type ResolvePromiseFn =
        unsafe extern "C" fn(i64, *const c_char, *const c_char, *const c_char) -> i32;
    type CallFunctionFn = unsafe extern "C" fn(
        i64,
        *const c_char,
        *const c_char,
        *const c_char,
        *const c_char,
    ) -> *mut c_char;
    type DrainJobsFn = unsafe extern "C" fn(i64) -> i32;
    type InterruptFn = unsafe extern "C" fn(i64);
    type GcFn = unsafe extern "C" fn(i64);

    /// 宿主回调桥：C 侧只认裸函数指针，闭包从这里中转。
    ///
    /// `last` 保存最近一次返回值。C 侧拿到指针后会**立即**拷贝成 `std::string`，
    /// 且从不释放（桌面侧返回值由 JNA 托管内存）。Rust 不能把这套约定照搬，
    /// 否则每次调用都泄漏一块内存；改成「复用同一块 CString，下次调用覆盖」。
    struct HostBridge {
        handler: Box<dyn Fn(&str, &str) -> String>,
        last: Mutex<CString>,
    }

    unsafe extern "C" fn host_trampoline(
        user: *mut c_void,
        name: *const c_char,
        args: *const c_char,
    ) -> *mut c_char {
        if user.is_null() || name.is_null() || args.is_null() {
            return std::ptr::null_mut();
        }
        let bridge = &*(user as *const HostBridge);
        let name = CStr::from_ptr(name).to_string_lossy();
        let args = CStr::from_ptr(args).to_string_lossy();
        let out = (bridge.handler)(&name, &args);
        let sanitized = out.replace('\0', " ");
        let mut guard = match bridge.last.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = CString::new(sanitized).unwrap_or_default();
        guard.as_ptr() as *mut c_char
    }

    /// 一个独立的 QuickJS 运行时。
    ///
    /// **绑定到创建它的线程**：C 侧 `JSRuntime` 不是线程安全的，`PhantomData`
    /// 让类型层面拒绝跨线程移动，比运行期偶发崩溃更容易定位。
    pub struct JsEngine {
        /// 持有库句柄保证函数指针有效；中断句柄会共享同一份 Arc
        _library: Arc<Library>,
        handle: i64,
        evaluate: EvaluateFn,
        set_modules: SetModulesFn,
        evaluate_module: EvaluateModuleFn,
        register_host: RegisterHostFn,
        resolve_promise: ResolvePromiseFn,
        call_function: CallFunctionFn,
        drain_jobs: DrainJobsFn,
        request_interrupt: InterruptFn,
        gc: GcFn,
        destroy: DestroyFn,
        free_string: FreeStringFn,
        path: PathBuf,
        /// 注册过的宿主回调；必须在运行时销毁之后才释放（见 Drop）
        host_bridge: Option<Box<HostBridge>>,
        _not_send: PhantomData<*const ()>,
    }

    /// 可跨线程使用的中断句柄。
    ///
    /// `JsEngine` 本身有线程亲和，但 `lb_request_interrupt` 只置中断标志，
    /// 可以从超时看门狗线程调用；句柄持有库的 Arc，保证中断前库不会被卸载。
    #[derive(Clone)]
    pub struct InterruptHandle {
        handle: i64,
        request: InterruptFn,
        _library: Arc<Library>,
    }

    // SAFETY: 只调用 C 侧线程安全的中断置位函数，不触碰 JSContext。
    unsafe impl Send for InterruptHandle {}
    unsafe impl Sync for InterruptHandle {}

    impl InterruptHandle {
        pub fn request(&self) {
            unsafe { (self.request)(self.handle) };
        }
    }

    impl JsEngine {
        /// 取得可跨线程的中断句柄；运行时销毁前调用方必须停止使用。
        pub fn interrupt_handle(&self) -> InterruptHandle {
            InterruptHandle {
                handle: self.handle,
                request: self.request_interrupt,
                _library: self._library.clone(),
            }
        }

        pub fn new() -> Result<Self, String> {
            let path = locate_library().ok_or_else(|| {
                "找不到 lifeboard-js 动态库；可设置 LIFEBOARD_JS_ENGINE 指向 dll".to_string()
            })?;
            // SAFETY: 库与符号的 ABI 由同一仓库的 C 桥定义，生命周期由 Self 持有
            let library = Arc::new(
                unsafe { Library::new(&path) }
                    .map_err(|error| format!("加载 {} 失败：{error}", path.display()))?,
            );
            let create: CreateFn = unsafe { load(&library, b"lb_create\0")? };
            let evaluate: EvaluateFn = unsafe { load(&library, b"lb_evaluate\0")? };
            let set_modules: SetModulesFn = unsafe { load(&library, b"lb_set_modules\0")? };
            let evaluate_module: EvaluateModuleFn =
                unsafe { load(&library, b"lb_evaluate_module\0")? };
            let register_host: RegisterHostFn =
                unsafe { load(&library, b"lb_register_host_functions\0")? };
            let resolve_promise: ResolvePromiseFn =
                unsafe { load(&library, b"lb_resolve_promise\0")? };
            let call_function: CallFunctionFn =
                unsafe { load(&library, b"lb_call_function\0")? };
            let drain_jobs: DrainJobsFn = unsafe { load(&library, b"lb_drain_jobs\0")? };
            let request_interrupt: InterruptFn =
                unsafe { load(&library, b"lb_request_interrupt\0")? };
            let gc: GcFn = unsafe { load(&library, b"lb_gc\0")? };
            let destroy: DestroyFn = unsafe { load(&library, b"lb_destroy\0")? };
            let free_string: FreeStringFn = unsafe { load(&library, b"lb_free_string\0")? };

            let handle = unsafe { create() };
            if handle == 0 {
                return Err("创建 QuickJS 运行时失败".to_string());
            }
            Ok(Self {
                _library: library,
                handle,
                evaluate,
                set_modules,
                evaluate_module,
                register_host,
                resolve_promise,
                call_function,
                drain_jobs,
                request_interrupt,
                gc,
                destroy,
                free_string,
                path,
                host_bridge: None,
                _not_send: PhantomData,
            })
        }

        pub fn library_path(&self) -> &Path {
            &self.path
        }

        /// 执行一段全局脚本；C 侧把结果转成调试字符串返回。
        pub fn evaluate(&self, code: &str, filename: &str) -> Result<String, String> {
            let raw = unsafe {
                (self.evaluate)(
                    self.handle,
                    c_string(code, "脚本")?.as_ptr(),
                    c_string(filename, "文件名")?.as_ptr(),
                )
            };
            self.consume(raw)
        }

        /// 注册模块名 → 源码。必须在 `evaluate_module` 之前调用。
        pub fn set_modules(&self, modules: &[(String, String)]) -> Result<(), String> {
            let names: Vec<&str> = modules.iter().map(|(name, _)| name.as_str()).collect();
            let sources: Vec<&str> = modules.iter().map(|(_, source)| source.as_str()).collect();
            let names_json = serde_json::to_string(&names).map_err(|e| e.to_string())?;
            let sources_json = serde_json::to_string(&sources).map_err(|e| e.to_string())?;
            unsafe {
                (self.set_modules)(
                    self.handle,
                    c_string(&names_json, "模块名")?.as_ptr(),
                    c_string(&sources_json, "模块源码")?.as_ptr(),
                );
            }
            Ok(())
        }

        /// 执行入口模块，返回其导出的名字列表。
        ///
        /// 注意：`set_modules` 会重建上下文，因此每次装载新插件都要重新注册宿主函数。
        pub fn evaluate_module(&self, entry: &str) -> Result<Vec<String>, String> {
            let raw =
                unsafe { (self.evaluate_module)(self.handle, c_string(entry, "入口")?.as_ptr()) };
            let text = self.consume(raw)?;
            serde_json::from_str::<Vec<String>>(&text)
                .map_err(|error| format!("模块导出不是字符串数组：{error}（{text}）"))
        }

        /// 注册宿主函数并安装回调。一个运行时只允许注册一次。
        pub fn register_host_functions<F>(&mut self, names: &[&str], handler: F) -> Result<(), String>
        where
            F: Fn(&str, &str) -> String + 'static,
        {
            if self.host_bridge.is_some() {
                return Err("宿主函数已注册；重建运行时请重新创建引擎".to_string());
            }
            let names_json = serde_json::to_string(names).map_err(|e| e.to_string())?;
            let bridge = Box::new(HostBridge {
                handler: Box::new(handler),
                last: Mutex::new(CString::default()),
            });
            let user_data = &*bridge as *const HostBridge as *mut c_void;
            unsafe {
                (self.register_host)(
                    self.handle,
                    c_string(&names_json, "宿主函数名")?.as_ptr(),
                    host_trampoline,
                    user_data,
                );
            }
            self.host_bridge = Some(bridge);
            Ok(())
        }

        /// 落地一个宿主异步结果。
        ///
        /// @param error 为 `Some` 时按 reject 处理（JS 侧进入 catch）
        pub fn resolve_promise(
            &self,
            token: &str,
            result_json: &str,
            error: Option<&str>,
        ) -> Result<bool, String> {
            let result = c_string(result_json, "异步结果")?;
            let error_c = match error {
                Some(text) => Some(c_string(text, "异步错误")?),
                None => None,
            };
            let code = unsafe {
                (self.resolve_promise)(
                    self.handle,
                    c_string(token, "token")?.as_ptr(),
                    result.as_ptr(),
                    error_c.as_ref().map_or(std::ptr::null(), |value| value.as_ptr()),
                )
            };
            Ok(code == 1)
        }

        /// 调用插件模块导出的函数。
        ///
        /// 返回值可能是 `<pending>`（宿主异步还没回来）。调用方用同一个
        /// `call_key` 再次调用即可接续同一个 Promise。
        pub fn call_function(
            &self,
            module: &str,
            function: &str,
            args_json: &str,
            call_key: &str,
        ) -> Result<String, String> {
            let raw = unsafe {
                (self.call_function)(
                    self.handle,
                    c_string(module, "模块名")?.as_ptr(),
                    c_string(function, "函数名")?.as_ptr(),
                    c_string(args_json, "参数")?.as_ptr(),
                    c_string(call_key, "callKey")?.as_ptr(),
                )
            };
            self.consume(raw)
        }

        /// 推进 Promise 微任务队列；返回执行的 job 数。
        pub fn drain_jobs(&self) -> i32 {
            unsafe { (self.drain_jobs)(self.handle) }
        }

        /// 请求中断当前脚本执行（到下一个安全点生效）。
        pub fn request_interrupt(&self) {
            unsafe { (self.request_interrupt)(self.handle) };
        }

        /// 触发一次 GC，回收脚本产生的临时对象。
        pub fn gc(&self) {
            unsafe { (self.gc)(self.handle) };
        }

        fn consume(&self, raw: *mut c_char) -> Result<String, String> {
            if raw.is_null() {
                return Err("QuickJS 返回空指针".to_string());
            }
            // SAFETY: C 侧保证返回以 NUL 结尾的堆字符串，由 lb_free_string 释放
            let text = unsafe { CStr::from_ptr(raw) }.to_string_lossy().into_owned();
            unsafe { (self.free_string)(raw) };
            if let Some(inner) = text
                .strip_prefix("<error:")
                .and_then(|value| value.strip_suffix('>'))
            {
                Err(inner.to_string())
            } else {
                Ok(text)
            }
        }
    }

    impl Drop for JsEngine {
        fn drop(&mut self) {
            if self.handle != 0 {
                unsafe { (self.destroy)(self.handle) };
                self.handle = 0;
            }
            // `host_bridge` 在 Drop 之后才按字段顺序释放：此时 C 侧已经不会再回调
            drop(self.host_bridge.take());
            // `library` 最后释放：先销毁运行时再卸载库
        }
    }

    fn c_string(value: &str, what: &str) -> Result<CString, String> {
        CString::new(value).map_err(|_| format!("{what}包含 NUL 字符"))
    }

    unsafe fn load<T: Copy>(library: &Library, name: &[u8]) -> Result<T, String> {
        let symbol = unsafe { library.get::<T>(name) }
            .map_err(|error| format!("缺少符号 {}：{error}", String::from_utf8_lossy(name)))?;
        Ok(*symbol)
    }

    /// 查找动态库：环境变量 → 仓库开发路径 → 可执行文件目录。
    pub fn locate_library() -> Option<PathBuf> {
        if let Ok(value) = std::env::var("LIFEBOARD_JS_ENGINE") {
            let path = PathBuf::from(value);
            if path.is_file() {
                return Some(path);
            }
        }
        let mut candidates = Vec::new();
        if let Ok(dir) = std::env::var("CARGO_MANIFEST_DIR") {
            candidates.push(
                PathBuf::from(dir)
                    .join("../../js-engine/src/desktopMain/resources/win32-x86-64/lifeboard-js.dll"),
            );
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(parent) = exe.parent() {
                candidates.push(parent.join("lifeboard-js.dll"));
            }
        }
        candidates.into_iter().find(|path| path.is_file())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn 能创建引擎并执行基础脚本() {
            let engine = JsEngine::new().expect("需要仓库内的 lifeboard-js.dll");
            assert_eq!(engine.evaluate("1 + 2", "test.js").unwrap(), "3");
            let text = engine.evaluate("'a' + 'b'", "test.js").unwrap();
            assert!(text.contains("ab"), "实际输出：{text}");
        }

        #[test]
        fn 执行异常会转成错误而不是伪造成功() {
            let engine = JsEngine::new().unwrap();
            let error = engine
                .evaluate("throw new Error('boom')", "test.js")
                .unwrap_err();
            assert!(error.contains("boom"), "实际错误：{error}");
        }

        #[test]
        fn 两次创建互不影响() {
            let first = JsEngine::new().unwrap();
            let second = JsEngine::new().unwrap();
            first.evaluate("globalThis.shared = 1", "a.js").unwrap();
            let text = second.evaluate("typeof globalThis.shared", "b.js").unwrap();
            assert!(text.contains("undefined"), "实际输出：{text}");
        }

        #[test]
        fn 模块装载并返回导出名() {
            let engine = JsEngine::new().unwrap();
            engine
                .set_modules(&[(
                    "main.js".to_string(),
                    "export function fetch(){ return 1 }".to_string(),
                )])
                .unwrap();
            let exports = engine.evaluate_module("main.js").unwrap();
            assert!(exports.contains(&"fetch".to_string()), "实际导出：{exports:?}");
        }

        #[test]
        fn 宿主函数同步调用与错误语义() {
            let mut engine = JsEngine::new().unwrap();
            engine
                .register_host_functions(&["demo.echo", "demo.fail"], |name, args| {
                    if name == "demo.fail" {
                        "<error:boom>".to_string()
                    } else {
                        format!("\"echo:{args}\"")
                    }
                })
                .unwrap();
            let text = engine.evaluate("demo.echo(1, 'a')", "t.js").unwrap();
            assert!(text.contains("echo:"), "实际输出：{text}");
            let error = engine.evaluate("demo.fail()", "t.js").unwrap_err();
            assert!(error.contains("boom"), "实际错误：{error}");
        }

        #[test]
        fn 宿主异步挂起后可由_resolve_promise_落地() {
            let mut engine = JsEngine::new().unwrap();
            engine
                .register_host_functions(&["demo.get"], |_name, _args| "<pending:tok-1>".to_string())
                .unwrap();
            let text = engine
                .evaluate(
                    "globalThis.answer = 'pending'; \
                     (async () => { globalThis.answer = await demo.get('u'); })();",
                    "t.js",
                )
                .unwrap();
            assert!(text.contains("Promise") || text.contains("undefined"), "实际输出：{text}");
            assert_eq!(engine.evaluate("globalThis.answer", "t.js").unwrap(), "pending");
            assert!(engine.resolve_promise("tok-1", "\"ok\"", None).unwrap());
            engine.drain_jobs();
            assert_eq!(engine.evaluate("globalThis.answer", "t.js").unwrap(), "ok");
        }
    }
}

#[cfg(not(windows))]
mod stub_impl {
    use std::path::Path;

    /// 非 Windows 平台在 Phase 6 接入同一份 C 桥后替换此实现。
    pub struct JsEngine {
        _private: (),
    }

    /// 桩句柄：需与真实实现一样可克隆（运行时按调用分发会复制一份）
    #[derive(Clone)]
    pub struct InterruptHandle;

    impl InterruptHandle {
        pub fn request(&self) {}
    }

    impl JsEngine {
        pub fn interrupt_handle(&self) -> InterruptHandle {
            InterruptHandle
        }

        pub fn new() -> Result<Self, String> {
            Err("当前平台尚未接入 quickjs-ng（Phase 6）".to_string())
        }

        pub fn library_path(&self) -> &Path {
            Path::new("")
        }

        pub fn evaluate(&self, _code: &str, _filename: &str) -> Result<String, String> {
            Err("当前平台尚未接入 quickjs-ng（Phase 6）".to_string())
        }

        pub fn set_modules(&self, _modules: &[(String, String)]) -> Result<(), String> {
            Err("当前平台尚未接入 quickjs-ng（Phase 6）".to_string())
        }

        pub fn evaluate_module(&self, _entry: &str) -> Result<Vec<String>, String> {
            Err("当前平台尚未接入 quickjs-ng（Phase 6）".to_string())
        }

        pub fn register_host_functions<F>(
            &mut self,
            _names: &[&str],
            _handler: F,
        ) -> Result<(), String>
        where
            F: Fn(&str, &str) -> String + 'static,
        {
            Err("当前平台尚未接入 quickjs-ng（Phase 6）".to_string())
        }

        pub fn resolve_promise(
            &self,
            _token: &str,
            _result_json: &str,
            _error: Option<&str>,
        ) -> Result<bool, String> {
            Err("当前平台尚未接入 quickjs-ng（Phase 6）".to_string())
        }

        pub fn call_function(
            &self,
            _module: &str,
            _function: &str,
            _args_json: &str,
            _call_key: &str,
        ) -> Result<String, String> {
            Err("当前平台尚未接入 quickjs-ng（Phase 6）".to_string())
        }

        pub fn drain_jobs(&self) -> i32 {
            0
        }

        pub fn request_interrupt(&self) {}

        pub fn gc(&self) {}
    }
}
