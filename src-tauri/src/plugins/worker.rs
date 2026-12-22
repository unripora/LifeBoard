//! 每插件一条线程持有 `PluginRuntime`。
//!
//! QuickJS 的 `JSContext` 有线程亲和：创建与使用必须在同一线程。
//! 因此运行时永远不跨线程移动，对外只暴露 `Send + Sync` 的 [`RuntimeWorker`]，
//! 内部用优先级队列把调用投给插件线程并阻塞等待回复。
//!
//! 队列分为控制调用（`detailUi`/`health`/`authState` 等）与后台调用
//! （`taskStep`/`fetch`），每批后台调用前先排空控制队列，避免长任务饿死交互。

use super::ws::WsHub;
use lifeboard_core::plugins::ctx::{AsyncHost, CtxBackend};
use lifeboard_core::plugins::engine::InterruptHandle;
use lifeboard_core::plugins::lifecycle::PluginRuntimePolicy;
use lifeboard_core::plugins::package::PluginPackage;
use lifeboard_core::plugins::runtime::PluginRuntime;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

/// 空闲泵间隔：与 Kotlin `JsPluginRuntime.startPump` 的 5ms 对齐，
/// 让插件后台 `await ctx.ws.recv` 这类循环在没有宿主调用时也能推进。
const IDLE_PUMP_INTERVAL: Duration = Duration::from_millis(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CallPriority {
    Control,
    Background,
}

enum Message {
    Call {
        sequence: u64,
        function: String,
        args_json: String,
        call_key: String,
        /// 开始执行时通知调用方：排队时间不计入截止时间。
        started: Option<Sender<()>>,
        /// 单次调用取消标记：超时只取消本次调用，不销毁运行时代。
        cancel: Arc<AtomicBool>,
        reply: Sender<Result<String, String>>,
    },
}

#[derive(Default)]
struct Queues {
    control: VecDeque<Message>,
    background: VecDeque<Message>,
    closed: bool,
}

type Queue = Arc<(Mutex<Queues>, Condvar)>;

/// 插件运行时句柄。
pub struct RuntimeWorker {
    plugin_id: String,
    queue: Queue,
    seq: AtomicU64,
    collect_date: Arc<Mutex<String>>,
    cancel: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    /// 该插件的 WS / LIVE 连接表：关闭运行时时显式断开，不依赖析构顺序。
    ws_hub: Option<Arc<WsHub>>,
    join: Mutex<Option<JoinHandle<()>>>,
    /// 兼容旧调用方的隔离标记：新超时语义不再 poison 运行时代。
    poisoned: AtomicBool,
    /// 运行时线程是否已退出；未退出前不得重新创建。
    shutdown_done: AtomicBool,
    /// 跨线程中断句柄：超时/关闭时让同步死循环在安全点退出。
    interrupt: Mutex<Option<InterruptHandle>>,
    /// 当前正在执行的调用序号；超时只在本次调用仍活跃时请求中断，
    /// 避免竞态打断紧接着的下一次调用。
    active_call: Arc<Mutex<Option<u64>>>,
    /// 最近一次调用时间与新实例空闲阈值（用于 Worker 上限后的空闲回收）。
    last_used_ms: AtomicU64,
    idle_timeout_ms: u64,
}

fn now_millis_u64() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn is_background_function(function: &str) -> bool {
    matches!(function, "taskStep" | "fetch")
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
        let queue: Queue = Arc::new((Mutex::new(Queues::default()), Condvar::new()));
        let thread_queue = queue.clone();
        let (ready_tx, ready_rx) = channel::<Result<InterruptHandle, String>>();
        let cancel: Arc<Mutex<Option<Arc<AtomicBool>>>> = Arc::new(Mutex::new(None));
        let cancel_slot = cancel.clone();
        let active_call: Arc<Mutex<Option<u64>>> = Arc::new(Mutex::new(None));
        let thread_active = active_call.clone();
        let idle_timeout_ms = policy.idle_timeout_sec as u64 * 1000;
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
                        let _ = ready_tx.send(Ok(runtime.interrupt_handle()));
                        'outer: loop {
                            let message = {
                                let (lock, changed) = &*thread_queue;
                                let mut guard = lock.lock().unwrap_or_else(|error| error.into_inner());
                                loop {
                                    if let Some(message) = guard.control.pop_front() {
                                        break Some(message);
                                    }
                                    if let Some(message) = guard.background.pop_front() {
                                        break Some(message);
                                    }
                                    if guard.closed {
                                        break None;
                                    }
                                    let (next, wait) = changed
                                        .wait_timeout(guard, IDLE_PUMP_INTERVAL)
                                        .unwrap_or_else(|error| error.into_inner());
                                    guard = next;
                                    if wait.timed_out() {
                                        drop(guard);
                                        // 后台 Promise（如插件自己的 ws 接收循环）靠这里推进
                                        runtime.pump();
                                        continue 'outer;
                                    }
                                }
                            };
                            let Some(Message::Call {
                                sequence,
                                function,
                                args_json,
                                call_key,
                                started,
                                cancel,
                                reply,
                            }) = message
                            else {
                                break;
                            };
                            if let Ok(mut active) = thread_active.lock() {
                                *active = Some(sequence);
                            }
                            if let Some(notify) = started {
                                let _ = notify.send(());
                            }
                            let result = runtime.call_cancellable(
                                &function,
                                &args_json,
                                &call_key,
                                Some(&cancel),
                            );
                            if let Ok(mut active) = thread_active.lock() {
                                if *active == Some(sequence) {
                                    *active = None;
                                }
                            }
                            let _ = reply.send(result);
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
            Ok(Ok(interrupt)) => Ok(Arc::new(Self {
                plugin_id,
                queue,
                seq: AtomicU64::new(0),
                collect_date,
                cancel,
                ws_hub,
                join: Mutex::new(Some(join)),
                poisoned: AtomicBool::new(false),
                shutdown_done: AtomicBool::new(false),
                interrupt: Mutex::new(Some(interrupt)),
                active_call,
                last_used_ms: AtomicU64::new(now_millis_u64()),
                idle_timeout_ms,
            })),
            Ok(Err(error)) => {
                let _ = join.join();
                Err(error)
            }
            Err(_) => Err("插件线程尚未就绪即退出".to_string()),
        }
    }

    fn enqueue(&self, message: Message, priority: CallPriority) -> Result<(), String> {
        let (lock, changed) = &*self.queue;
        let mut guard = lock.lock().unwrap_or_else(|error| error.into_inner());
        if guard.closed {
            return Err("插件运行时已关闭".to_string());
        }
        match priority {
            CallPriority::Control => guard.control.push_back(message),
            CallPriority::Background => guard.background.push_back(message),
        }
        changed.notify_one();
        Ok(())
    }

    /// 调用插件导出的函数，阻塞直到结果返回。
    pub fn call(&self, function: &str, args_json: &str) -> Result<String, String> {
        let priority = if is_background_function(function) {
            CallPriority::Background
        } else {
            CallPriority::Control
        };
        self.call_inner(function, args_json, priority, None)
    }

    /// 带宿主截止时间的控制调用（`webPage`/`webConfig`）。
    ///
    /// 截止时间只约束**实际执行**，排队等待不计入；超时只失败本次调用，
    /// 不 poison 运行时代，也不关闭插件线程。
    pub fn call_with_deadline(
        &self,
        function: &str,
        args_json: &str,
        deadline_ms: u64,
    ) -> Result<String, String> {
        self.call_inner(function, args_json, CallPriority::Control, Some(deadline_ms))
    }

    fn call_inner(
        &self,
        function: &str,
        args_json: &str,
        priority: CallPriority,
        deadline_ms: Option<u64>,
    ) -> Result<String, String> {
        self.touch();
        let sequence = self.seq.fetch_add(1, Ordering::SeqCst);
        let call_key = format!("{}#{function}#{sequence}", self.plugin_id);
        let (reply, reply_rx) = channel();
        let (started_tx, started_rx) = if deadline_ms.is_some() {
            let (tx, rx) = channel();
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let message = Message::Call {
            sequence,
            function: function.to_string(),
            args_json: args_json.to_string(),
            call_key,
            started: started_tx,
            cancel: cancel.clone(),
            reply,
        };
        self.enqueue(message, priority)?;
        if let Some(started_rx) = started_rx {
            // 排队等待不计入截止时间；运行时关闭时发送端被丢弃，这里立即失败
            started_rx
                .recv()
                .map_err(|_| "插件运行时已关闭".to_string())?;
            let wait = Duration::from_millis(deadline_ms.unwrap_or(1).max(1));
            match reply_rx.recv_timeout(wait) {
                Ok(result) => result,
                Err(RecvTimeoutError::Timeout) => {
                    // 只有本次调用仍在执行时才请求解释器中断，避免误伤紧接着的下一次调用
                    let active = self
                        .active_call
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    if *active == Some(sequence) {
                        cancel.store(true, Ordering::SeqCst);
                        if let Ok(guard) = self.interrupt.lock() {
                            if let Some(handle) = guard.as_ref() {
                                handle.request();
                            }
                        }
                    }
                    Err(format!(
                        "插件 {function} 超过 {}ms 截止时间，本次调用失败",
                        deadline_ms.unwrap_or(0)
                    ))
                }
                Err(RecvTimeoutError::Disconnected) => Err("插件运行时无响应".to_string()),
            }
        } else {
            reply_rx
                .recv()
                .map_err(|_| "插件运行时无响应".to_string())?
        }
    }

    /// 兼容旧调用方：新语义下超时不再标记隔离，始终返回 false。
    pub fn is_poisoned(&self) -> bool {
        self.poisoned.load(Ordering::SeqCst)
    }

    fn touch(&self) {
        self.last_used_ms.store(now_millis_u64(), Ordering::SeqCst);
    }

    pub fn last_used_ms(&self) -> u64 {
        self.last_used_ms.load(Ordering::SeqCst)
    }

    /// 空闲超过策略阈值（用于多插件时的 Worker 上限回收）。
    pub fn is_idle(&self, now_ms: u64) -> bool {
        self.idle_timeout_ms > 0
            && now_ms.saturating_sub(self.last_used_ms.load(Ordering::SeqCst))
                >= self.idle_timeout_ms
    }

    /// 运行时线程是否已完全退出。
    pub fn is_shutdown_done(&self) -> bool {
        self.shutdown_done.load(Ordering::SeqCst)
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
        {
            let (lock, changed) = &*self.queue;
            let mut guard = lock.lock().unwrap_or_else(|error| error.into_inner());
            guard.closed = true;
            guard.control.clear();
            guard.background.clear();
            changed.notify_all();
        }
        if let Ok(mut guard) = self.join.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
        self.shutdown_done.store(true, Ordering::SeqCst);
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
        // 同步死循环不会自己检查 cancel 标志：必须请求解释器在安全点退出，
        // 否则 shutdown 的 join 会永久挂住。
        if let Ok(guard) = self.interrupt.lock() {
            if let Some(handle) = guard.as_ref() {
                handle.request();
            }
        }
    }
}

impl Drop for RuntimeWorker {
    fn drop(&mut self) {
        self.cancel_now();
        {
            let (lock, changed) = &*self.queue;
            if let Ok(mut guard) = lock.lock() {
                guard.closed = true;
                guard.control.clear();
                guard.background.clear();
                changed.notify_all();
            }
        }
        if let Ok(mut guard) = self.join.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
    }
}
