//! 每插件一条线程持有 `PluginRuntime`。
//!
//! QuickJS 的 `JSContext` 有线程亲和：创建与使用必须在同一线程。
//! 因此运行时永远不跨线程移动，对外只暴露 `Send + Sync` 的 [`RuntimeWorker`]，
//! 内部用 `mpsc` 把调用投给插件线程并阻塞等待回复。

use super::ws::WsHub;
use lifeboard_core::plugins::ctx::{AsyncHost, CtxBackend};
use lifeboard_core::plugins::lifecycle::PluginRuntimePolicy;
use lifeboard_core::plugins::package::PluginPackage;
use lifeboard_core::plugins::runtime::PluginRuntime;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

/// 空闲泵间隔：与 Kotlin `JsPluginRuntime.startPump` 的 5ms 对齐，
/// 让插件后台 `await ctx.ws.recv` 这类循环在没有宿主调用时也能推进。
const IDLE_PUMP_INTERVAL: Duration = Duration::from_millis(5);

enum Message {
    Call {
        function: String,
        args_json: String,
        call_key: String,
        reply: Sender<Result<String, String>>,
    },
    Shutdown,
}

/// 插件运行时句柄。
pub struct RuntimeWorker {
    plugin_id: String,
    sender: Sender<Message>,
    seq: AtomicU64,
    collect_date: Arc<Mutex<String>>,
    cancel: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    /// 该插件的 WS / LIVE 连接表：关闭运行时时显式断开，不依赖析构顺序。
    ws_hub: Option<Arc<WsHub>>,
    join: Mutex<Option<JoinHandle<()>>>,
}

impl RuntimeWorker {
    pub fn start(
        package: Arc<PluginPackage>,
        backend: Box<dyn CtxBackend + Send>,
        async_host: Option<Box<dyn AsyncHost + Send>>,
        policy: PluginRuntimePolicy,
        collect_date: Arc<Mutex<String>>,
        ws_hub: Option<Arc<WsHub>>,
    ) -> Result<Arc<Self>, String> {
        let plugin_id = package.manifest.id.clone();
        let (sender, receiver) = channel::<Message>();
        let (ready_tx, ready_rx) = channel::<Result<(), String>>();
        let cancel: Arc<Mutex<Option<Arc<AtomicBool>>>> = Arc::new(Mutex::new(None));
        let cancel_slot = cancel.clone();
        let name = format!("plugin-{plugin_id}");
        let join = std::thread::Builder::new()
            .name(name)
            .spawn(move || {
                let backend: Box<dyn CtxBackend> = backend;
                let async_host: Option<Box<dyn AsyncHost>> =
                    async_host.map(|host| host as Box<dyn AsyncHost>);
                match PluginRuntime::start(&package, backend, async_host, policy) {
                    Ok(runtime) => {
                        if let Ok(mut slot) = cancel_slot.lock() {
                            *slot = Some(runtime.cancel_handle());
                        }
                        let _ = ready_tx.send(Ok(()));
                        loop {
                            match receiver.recv_timeout(IDLE_PUMP_INTERVAL) {
                                Ok(Message::Call {
                                    function,
                                    args_json,
                                    call_key,
                                    reply,
                                }) => {
                                    let result = runtime.call(&function, &args_json, &call_key);
                                    let _ = reply.send(result);
                                }
                                Ok(Message::Shutdown) => break,
                                Err(RecvTimeoutError::Timeout) => {
                                    // 后台 Promise（如插件自己的 ws 接收循环）靠这里推进
                                    runtime.pump();
                                }
                                Err(RecvTimeoutError::Disconnected) => break,
                            }
                        }
                        let _ = runtime.unload();
                    }
                    Err(error) => {
                        let _ = ready_tx.send(Err(error));
                    }
                }
            })
            .map_err(|error| format!("启动插件线程失败：{error}"))?;

        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Arc::new(Self {
                plugin_id,
                sender,
                seq: AtomicU64::new(0),
                collect_date,
                cancel,
                ws_hub,
                join: Mutex::new(Some(join)),
            })),
            Ok(Err(error)) => {
                let _ = join.join();
                Err(error)
            }
            Err(_) => Err("插件线程尚未就绪即退出".to_string()),
        }
    }

    /// 调用插件导出的函数，阻塞直到结果返回。
    pub fn call(&self, function: &str, args_json: &str) -> Result<String, String> {
        let sequence = self.seq.fetch_add(1, Ordering::SeqCst);
        let call_key = format!("{}#{function}#{sequence}", self.plugin_id);
        let (reply, reply_rx) = channel();
        let message = Message::Call {
            function: function.to_string(),
            args_json: args_json.to_string(),
            call_key,
            reply,
        };
        self.sender
            .send(message)
            .map_err(|_| "插件运行时已关闭".to_string())?;
        reply_rx.recv().map_err(|_| "插件运行时无响应".to_string())?
    }

    /// 绑定当前采集日期，供 `ctx.reportRawRecords` 缺省日期时使用。
    pub fn set_collect_date(&self, date: &str) {
        if let Ok(mut guard) = self.collect_date.lock() {
            *guard = date.to_string();
        }
    }

    /// 关闭运行时并等待线程退出。
    pub fn shutdown(&self) {
        self.cancel_now();
        let _ = self.sender.send(Message::Shutdown);
        if let Ok(mut guard) = self.join.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
    }

    /// 置取消标记：正在等待宿主异步结果的调用会尽快返回，避免关闭被卡住。
    /// 同时断开该插件全部 WS 连接与实时订阅（停用/卸载/覆盖后不再重连）。
    fn cancel_now(&self) {
        if let Ok(slot) = self.cancel.lock() {
            if let Some(flag) = slot.as_ref() {
                flag.store(true, Ordering::SeqCst);
            }
        }
        if let Some(hub) = &self.ws_hub {
            hub.cancel_all();
        }
    }
}

impl Drop for RuntimeWorker {
    fn drop(&mut self) {
        self.cancel_now();
        let _ = self.sender.send(Message::Shutdown);
        if let Ok(mut guard) = self.join.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
    }
}
