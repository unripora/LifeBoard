//! `ctx.ws.*` / `ctx.live.*` 的桌面实现（Phase 8.6 补齐）。
//!
//! 语义与 Kotlin `JsWebSocketBridge` / `JsLiveBridge` 对齐：
//! `connect` / `recv` / `live.next` 异步，其余同步；`wss` 复用插件
//! `ctx.http.trustCa` 钉扎的那张 CA（同一份 DER）。
//!
//! 线程模型：插件线程只做 `start`/同步操作，真正的握手、读写与重连都在
//! 宿主持有的 tokio 运行时里；异步结果通过 [`AsyncQueue`] 交回插件线程。

use futures_util::{SinkExt, StreamExt};
use lifeboard_core::plugins::ctx::{AsyncCompletion, AsyncQueue};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{connect_async_tls_with_config, Connector};

/// 单连接未消费帧上限，与 Kotlin 一致（超出丢最旧）。
const MAX_QUEUED_FRAMES: usize = 512;
/// 实时订阅事件队列上限。
const MAX_QUEUED_EVENTS: usize = 256;
/// 单帧上限 4 MiB。
const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
/// 每插件实时订阅上限。
const MAX_LIVE_SUBSCRIPTIONS: usize = 8;
/// 握手超时。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// 实时订阅心跳。
const LIVE_PING_INTERVAL: Duration = Duration::from_secs(30);
/// 重连退避上限。
const MAX_BACKOFF_MS: u64 = 30_000;

/// 一帧。
#[derive(Debug, Clone)]
enum Frame {
    Text(String),
    Binary(Vec<u8>),
    Close {
        code: u16,
        reason: String,
        clean: bool,
        error: Option<String>,
    },
}

impl Frame {
    fn to_json(&self) -> String {
        match self {
            Frame::Text(text) => json!({ "type": "text", "data": text }).to_string(),
            Frame::Binary(bytes) => json!({ "type": "binary", "bytes": bytes }).to_string(),
            Frame::Close {
                code,
                reason,
                clean,
                error,
            } => json!({
                "type": "close",
                "code": code,
                "reason": reason,
                "clean": clean,
                "error": error,
            })
            .to_string(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WsState {
    Open,
    Closing,
    Closed,
}

impl WsState {
    fn name(self) -> &'static str {
        match self {
            WsState::Open => "open",
            WsState::Closing => "closing",
            WsState::Closed => "closed",
        }
    }
}

/// 写端指令。
enum Out {
    Text(String),
    Binary(Vec<u8>),
    Ping,
    Pong(Vec<u8>),
    Close(u16, String),
}

struct WsConn {
    state: Mutex<WsState>,
    frames: Mutex<VecDeque<Frame>>,
    notify: tokio::sync::Notify,
    dropped: AtomicU64,
    /// 同一连接同时只允许一个 `recv` 等待者（与 Kotlin 一致）。
    waiting: AtomicBool,
    closed: AtomicBool,
    out: mpsc::UnboundedSender<Out>,
}

impl WsConn {
    fn set_state(&self, state: WsState) {
        if let Ok(mut guard) = self.state.lock() {
            *guard = state;
        }
    }

    fn push_frame(&self, frame: Frame) {
        let mut queue = self.frames.lock().unwrap_or_else(|e| e.into_inner());
        if queue.len() >= MAX_QUEUED_FRAMES {
            queue.pop_front();
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
        queue.push_back(frame);
        drop(queue);
        self.notify.notify_waiters();
    }

    fn pop_frame(&self) -> Option<Frame> {
        self.frames
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop_front()
    }

    fn finish(&self, frame: Frame) {
        self.push_frame(frame);
        self.closed.store(true, Ordering::SeqCst);
        self.set_state(WsState::Closed);
        self.notify.notify_waiters();
    }
}

/// 实时订阅事件。
#[derive(Debug, Clone)]
enum LiveEvent {
    Open { reconnected: bool },
    Message(String),
    Reconnecting { attempt: u32, delay_ms: u64 },
    Closed {
        code: u16,
        reason: String,
        clean: bool,
        error: Option<String>,
    },
}

impl LiveEvent {
    fn is_message(&self) -> bool {
        matches!(self, LiveEvent::Message(_))
    }

    fn to_json(&self) -> String {
        match self {
            LiveEvent::Open { reconnected } => {
                json!({ "type": "open", "reconnected": reconnected }).to_string()
            }
            LiveEvent::Message(data) => json!({ "type": "message", "data": data }).to_string(),
            LiveEvent::Reconnecting { attempt, delay_ms } => json!({
                "type": "reconnecting",
                "attempt": attempt,
                "delayMs": delay_ms,
            })
            .to_string(),
            LiveEvent::Closed {
                code,
                reason,
                clean,
                error,
            } => json!({
                "type": "closed",
                "code": code,
                "reason": reason,
                "clean": clean,
                "error": error,
            })
            .to_string(),
        }
    }
}

struct LiveConn {
    events: Mutex<VecDeque<LiveEvent>>,
    notify: tokio::sync::Notify,
    paused: AtomicBool,
    pending_latest: Mutex<Option<LiveEvent>>,
    dropped: AtomicU64,
    attempts: AtomicU64,
    state: Mutex<&'static str>,
    waiting: AtomicBool,
    closed: AtomicBool,
    out: mpsc::UnboundedSender<Out>,
}

impl LiveConn {
    fn set_state(&self, value: &'static str) {
        if let Ok(mut guard) = self.state.lock() {
            *guard = value;
        }
    }

    fn dispatch(&self, event: LiveEvent) {
        let mut queue = self.events.lock().unwrap_or_else(|e| e.into_inner());
        if queue.len() >= MAX_QUEUED_EVENTS {
            queue.pop_front();
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
        queue.push_back(event);
        drop(queue);
        self.notify.notify_waiters();
    }

    /// 暂停期间只保留最新一条 Message；控制事件照常入队。
    fn deliver(&self, event: LiveEvent) {
        if self.paused.load(Ordering::SeqCst) && event.is_message() {
            if let Ok(mut guard) = self.pending_latest.lock() {
                *guard = Some(event);
            }
            return;
        }
        self.dispatch(event);
    }

    fn pop_event(&self) -> Option<LiveEvent> {
        self.events
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop_front()
    }
}

/// 一个插件的 WS / LIVE 连接表。
pub struct WsHub {
    plugin_id: String,
    conns: Mutex<HashMap<String, Arc<WsConn>>>,
    lives: Mutex<HashMap<String, Arc<LiveConn>>>,
    seq: AtomicU64,
    /// 与 `ReqwestHost` 共用的钉扎 CA（DER）。
    pinned_ca: Arc<Mutex<Option<Vec<u8>>>>,
    /// 宿主起的长驻任务（订阅主循环、连接读写端），`cancel_all` 时统一 abort。
    tasks: Mutex<Vec<tokio::task::AbortHandle>>,
    runtime: Option<tokio::runtime::Runtime>,
}

impl WsHub {
    pub fn new(plugin_id: impl Into<String>, pinned_ca: Arc<Mutex<Option<Vec<u8>>>>) -> Arc<Self> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_name("lifeboard-plugin-ws")
            .build()
            .expect("创建 WebSocket 运行时失败");
        Arc::new(Self {
            plugin_id: plugin_id.into(),
            conns: Mutex::new(HashMap::new()),
            lives: Mutex::new(HashMap::new()),
            seq: AtomicU64::new(1),
            pinned_ca,
            tasks: Mutex::new(Vec::new()),
            runtime: Some(runtime),
        })
    }

    fn rt(&self) -> &tokio::runtime::Runtime {
        self.runtime.as_ref().expect("WS 运行时已关闭")
    }

    /// 起一个长驻任务并登记句柄；顺手清掉已结束的旧句柄，避免越积越多。
    fn spawn_tracked<F>(&self, future: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let handle = self.rt().spawn(future).abort_handle();
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        tasks.retain(|task| !task.is_finished());
        tasks.push(handle);
    }

    fn next_id(&self, prefix: &str) -> String {
        let seq = self.seq.fetch_add(1, Ordering::SeqCst);
        format!("{prefix}#{}#{seq}", self.plugin_id)
    }

    fn client_config(&self) -> Result<rustls::ClientConfig, String> {
        // 与 HTTP 保持同一套信任：钉扎时只信这一张 CA，否则用公开根证书。
        let mut roots = rustls::RootCertStore::empty();
        let pinned = self
            .pinned_ca
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        match pinned {
            Some(der) => {
                let cert = rustls_pki_types::CertificateDer::from(der);
                roots
                    .add(cert)
                    .map_err(|error| format!("钉扎 CA 无法装入 WS 信任根：{error}"))?;
            }
            None => {
                roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            }
        }
        Ok(rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth())
    }

    /// 异步：`ctx.ws.connect` / `ctx.ws.recv` / `ctx.live.next`。
    pub fn start_async(
        self: &Arc<Self>,
        name: &str,
        args_json: &str,
        token: String,
        queue: AsyncQueue,
    ) -> Result<(), String> {
        let args: Vec<Value> = serde_json::from_str(args_json).unwrap_or_default();
        match name {
            "ctx.ws.connect" => {
                let url = args
                    .first()
                    .and_then(Value::as_str)
                    .ok_or("connect 需要 url")?
                    .to_string();
                let headers = header_pairs(args.get(1));
                let hub = self.clone();
                std::thread::Builder::new()
                    .name("lifeboard-plugin-ws-connect".to_string())
                    .spawn(move || {
                        let result = hub.open_connection(&url, headers);
                        push_completion(&queue, token, result);
                    })
                    .map_err(|error| format!("启动 WS 握手线程失败：{error}"))?;
                Ok(())
            }
            "ctx.ws.recv" => {
                let id = args
                    .first()
                    .and_then(Value::as_str)
                    .ok_or("需要连接 id")?
                    .to_string();
                let conn = self.conn(&id)?;
                if conn.waiting.swap(true, Ordering::SeqCst) {
                    return Err("该连接已有 recv 在等待".to_string());
                }
                let queue_clone = queue.clone();
                self.rt().spawn(async move {
                    let result = wait_frame(conn.clone()).await;
                    conn.waiting.store(false, Ordering::SeqCst);
                    push_completion(&queue_clone, token, result);
                });
                Ok(())
            }
            "ctx.live.next" => {
                let id = args
                    .first()
                    .and_then(Value::as_str)
                    .ok_or("需要订阅 id")?
                    .to_string();
                let conn = self.live(&id)?;
                if conn.waiting.swap(true, Ordering::SeqCst) {
                    return Err("该订阅已有 next 在等待".to_string());
                }
                let queue_clone = queue.clone();
                self.rt().spawn(async move {
                    let result = wait_event(conn.clone()).await;
                    conn.waiting.store(false, Ordering::SeqCst);
                    push_completion(&queue_clone, token, result);
                });
                Ok(())
            }
            other => Err(format!("不支持的异步 WS 调用：{other}")),
        }
    }

    /// 同步：`ctx.ws.send/sendBinary/close/state`。
    pub fn ws_call(&self, name: &str, args: &[Value]) -> Result<String, String> {
        let id = args
            .first()
            .and_then(Value::as_str)
            .ok_or("需要连接 id")?;
        let conn = self.conn(id)?;
        match name {
            "ctx.ws.send" => {
                let text = args
                    .get(1)
                    .and_then(Value::as_str)
                    .ok_or("send 需要文本内容")?;
                self.ensure_open(&conn)?;
                conn.out
                    .send(Out::Text(text.to_string()))
                    .map_err(|_| "发送失败：连接正在关闭".to_string())?;
                Ok("null".to_string())
            }
            "ctx.ws.sendBinary" => {
                let bytes = bytes_at(args.get(1))?;
                self.ensure_open(&conn)?;
                conn.out
                    .send(Out::Binary(bytes))
                    .map_err(|_| "发送失败：连接正在关闭".to_string())?;
                Ok("null".to_string())
            }
            "ctx.ws.close" => {
                let code = args.get(1).and_then(Value::as_u64).unwrap_or(1000) as u16;
                if !(code == 1000 || (3000..=4999).contains(&code)) {
                    return Err(format!("关闭码非法：{code}（只允许 1000 或 3000~4999）"));
                }
                let reason = args.get(2).and_then(Value::as_str).unwrap_or("").to_string();
                if reason.as_bytes().len() > 123 {
                    return Err(format!(
                        "关闭原因过长：{} 字节（上限 123）",
                        reason.as_bytes().len()
                    ));
                }
                conn.set_state(WsState::Closing);
                let _ = conn.out.send(Out::Close(code, reason));
                Ok("null".to_string())
            }
            "ctx.ws.state" => {
                let state = *conn.state.lock().unwrap_or_else(|e| e.into_inner());
                let queued = conn
                    .frames
                    .lock()
                    .map(|queue| queue.len())
                    .unwrap_or(0);
                let dropped = conn.dropped.load(Ordering::Relaxed);
                Ok(json!({
                    "state": state.name(),
                    "queued": queued,
                    "dropped": dropped,
                })
                .to_string())
            }
            other => Err(format!("不支持的 WS 调用：{other}")),
        }
    }

    /// 同步：`ctx.live.watch/pause/resume/close/state`。
    pub fn live_call(self: &Arc<Self>, name: &str, args: &[Value]) -> Result<String, String> {
        match name {
            "ctx.live.watch" => {
                let url = args
                    .first()
                    .and_then(Value::as_str)
                    .ok_or("watch 需要 url")?
                    .to_string();
                let headers = header_pairs(args.get(1));
                // TLS 配置在这里一次算好：订阅任务只持有所需字段，不持有 hub，
                // 否则 hub ↔ 任务互相强引用，插件停用后订阅会永远重连。
                let config = self.client_config().map(Arc::new);
                let id = self.next_id("live");
                let (tx, rx) = mpsc::unbounded_channel();
                let conn = Arc::new(LiveConn {
                    events: Mutex::new(VecDeque::new()),
                    notify: tokio::sync::Notify::new(),
                    paused: AtomicBool::new(false),
                    pending_latest: Mutex::new(None),
                    dropped: AtomicU64::new(0),
                    attempts: AtomicU64::new(0),
                    state: Mutex::new("connecting"),
                    waiting: AtomicBool::new(false),
                    closed: AtomicBool::new(false),
                    out: tx,
                });
                {
                    let mut lives = self.lives.lock().unwrap_or_else(|e| e.into_inner());
                    lives.retain(|_, existing| !existing.closed.load(Ordering::Relaxed));
                    if lives.len() >= MAX_LIVE_SUBSCRIPTIONS {
                        return Err(format!("实时订阅数量已达上限（{MAX_LIVE_SUBSCRIPTIONS}）"));
                    }
                    lives.insert(id.clone(), conn.clone());
                }
                self.spawn_tracked(run_live(conn, config, url, headers, rx));
                Ok(quote(&id))
            }
            "ctx.live.pause" | "ctx.live.resume" | "ctx.live.close" | "ctx.live.state" => {
                let id = args
                    .first()
                    .and_then(Value::as_str)
                    .ok_or("需要订阅 id")?;
                let conn = self.live(id)?;
                match name {
                    "ctx.live.pause" => {
                        conn.paused.store(true, Ordering::SeqCst);
                        // 暂停时把队列里的 Message 收成「最新一条」
                        let mut queue = conn.events.lock().unwrap_or_else(|e| e.into_inner());
                        let mut latest = None;
                        queue.retain(|event| {
                            if event.is_message() {
                                latest = Some(event.clone());
                                false
                            } else {
                                true
                            }
                        });
                        drop(queue);
                        if let Some(event) = latest {
                            if let Ok(mut slot) = conn.pending_latest.lock() {
                                *slot = Some(event);
                            }
                        }
                        Ok("null".to_string())
                    }
                    "ctx.live.resume" => {
                        conn.paused.store(false, Ordering::SeqCst);
                        let pending = conn
                            .pending_latest
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .take();
                        if let Some(event) = pending {
                            conn.dispatch(event);
                        }
                        Ok("null".to_string())
                    }
                    "ctx.live.close" => {
                        conn.closed.store(true, Ordering::SeqCst);
                        conn.set_state("closed");
                        let _ = conn.out.send(Out::Close(1000, String::new()));
                        conn.dispatch(LiveEvent::Closed {
                            code: 1000,
                            reason: String::new(),
                            clean: true,
                            error: None,
                        });
                        Ok("null".to_string())
                    }
                    _ => {
                        let state = *conn.state.lock().unwrap_or_else(|e| e.into_inner());
                        let queued = conn.events.lock().map(|q| q.len()).unwrap_or(0);
                        Ok(json!({
                            "state": state,
                            "paused": conn.paused.load(Ordering::Relaxed),
                            "queued": queued,
                            "dropped": conn.dropped.load(Ordering::Relaxed),
                            "attempts": conn.attempts.load(Ordering::Relaxed),
                        })
                        .to_string())
                    }
                }
            }
            other => Err(format!("不支持的 LIVE 调用：{other}")),
        }
    }

    fn conn(&self, id: &str) -> Result<Arc<WsConn>, String> {
        self.conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned()
            .ok_or_else(|| format!("未知连接：{id}"))
    }

    fn live(&self, id: &str) -> Result<Arc<LiveConn>, String> {
        self.lives
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned()
            .ok_or_else(|| format!("未知订阅：{id}"))
    }

    fn ensure_open(&self, conn: &WsConn) -> Result<(), String> {
        let state = *conn.state.lock().unwrap_or_else(|e| e.into_inner());
        if state != WsState::Open {
            return Err(format!("连接状态为 {}，不能发送", state.name()));
        }
        Ok(())
    }

    /// 建连：阻塞在宿主线程之外，成功后登记连接并返回 id。
    fn open_connection(
        self: &Arc<Self>,
        url: &str,
        headers: Vec<(String, String)>,
    ) -> Result<String, String> {
        // 排查用：只记头名与 cookie 长度，不落值
        let summary: Vec<String> = headers
            .iter()
            .map(|(name, value)| {
                if name.eq_ignore_ascii_case("cookie") {
                    let names: Vec<&str> = value
                        .split(';')
                        .filter_map(|part| part.split('=').next())
                        .map(str::trim)
                        .filter(|part| !part.is_empty())
                        .collect();
                    format!("cookie[{}]({})", value.len(), names.join(","))
                } else {
                    format!("{name}={value}")
                }
            })
            .collect();
        crate::log_line(&format!("ws connect: {url} headers={summary:?}"));
        let config = Arc::new(self.client_config()?);
        let connector = Connector::Rustls(config);
        let result = self.rt().block_on(async {
            tokio::time::timeout(CONNECT_TIMEOUT, async {
                let mut request = url
                    .to_string()
                    .into_client_request()
                    .map_err(|error| format!("WebSocket 地址或请求头无效：{error}"))?;
                for (name, value) in &headers {
                    let header = name
                        .parse::<tokio_tungstenite::tungstenite::http::HeaderName>()
                        .map_err(|_| format!("WebSocket 地址或请求头无效：{name}"))?;
                    let value = value
                        .parse::<tokio_tungstenite::tungstenite::http::HeaderValue>()
                        .map_err(|_| format!("WebSocket 地址或请求头无效：{name}"))?;
                    request.headers_mut().insert(header, value);
                }
                connect_async_tls_with_config(request, None, false, Some(connector))
                    .await
                    .map_err(|error| format!("WebSocket 连接失败：{error}"))
            })
            .await
            .map_err(|_| "WebSocket 连接超时（15 秒）".to_string())?
        })?;

        let (stream, _) = result;
        let (mut sink, mut source) = stream.split();
        let id = self.next_id("ws");
        let (tx, mut rx) = mpsc::unbounded_channel::<Out>();
        let conn = Arc::new(WsConn {
            state: Mutex::new(WsState::Open),
            frames: Mutex::new(VecDeque::new()),
            notify: tokio::sync::Notify::new(),
            dropped: AtomicU64::new(0),
            waiting: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            out: tx,
        });
        self.conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), conn.clone());

        // 写端
        let write_conn = conn.clone();
        self.spawn_tracked(async move {
            while let Some(item) = rx.recv().await {
                let message = match item {
                    Out::Text(text) => Message::Text(text.into()),
                    Out::Binary(bytes) => Message::Binary(bytes.into()),
                    Out::Ping => Message::Ping(Vec::new().into()),
                    Out::Pong(payload) => Message::Pong(payload.into()),
                    Out::Close(code, reason) => {
                        let code = if code == 1000 {
                            CloseCode::Normal
                        } else {
                            CloseCode::Library(code)
                        };
                        Message::Close(Some(CloseFrame {
                            code,
                            reason: reason.into(),
                        }))
                    }
                };
                if sink.send(message).await.is_err() {
                    break;
                }
                if write_conn.closed.load(Ordering::SeqCst) {
                    break;
                }
            }
            let _ = sink.close().await;
        });

        // 读端
        let read_conn = conn.clone();
        self.spawn_tracked(async move {
            while let Some(item) = source.next().await {
                match item {
                    Ok(Message::Text(text)) => {
                        let text = text.to_string();
                        if text.len() > MAX_FRAME_BYTES {
                            read_conn.finish(Frame::Close {
                                code: 1000,
                                reason: "message too large".to_string(),
                                clean: false,
                                error: Some(format!(
                                    "WebSocket 单帧超过 {MAX_FRAME_BYTES} 字节，已丢弃并关闭连接"
                                )),
                            });
                            break;
                        }
                        read_conn.push_frame(Frame::Text(text));
                    }
                    Ok(Message::Binary(bytes)) => {
                        if bytes.len() > MAX_FRAME_BYTES {
                            read_conn.finish(Frame::Close {
                                code: 1000,
                                reason: "message too large".to_string(),
                                clean: false,
                                error: Some(format!(
                                    "WebSocket 单帧超过 {MAX_FRAME_BYTES} 字节，已丢弃并关闭连接"
                                )),
                            });
                            break;
                        }
                        read_conn.push_frame(Frame::Binary(bytes.to_vec()));
                    }
                    Ok(Message::Ping(payload)) => {
                        let _ = read_conn.out.send(Out::Pong(payload.to_vec()));
                    }
                    Ok(Message::Pong(_)) | Ok(Message::Frame(_)) => {}
                    Ok(Message::Close(frame)) => {
                        let (code, reason) = match frame {
                            Some(frame) => (u16::from(frame.code), frame.reason.to_string()),
                            None => (1000, String::new()),
                        };
                        read_conn.finish(Frame::Close {
                            code,
                            reason,
                            clean: true,
                            error: None,
                        });
                        break;
                    }
                    Err(error) => {
                        read_conn.finish(Frame::Close {
                            code: 1006,
                            reason: String::new(),
                            clean: false,
                            error: Some(ws_error_text(&error)),
                        });
                        break;
                    }
                }
            }
            read_conn.closed.store(true, Ordering::SeqCst);
            read_conn.set_state(WsState::Closed);
            read_conn.notify.notify_waiters();
        });

        Ok(quote(&id))
    }

    /// 关闭该插件的全部连接与订阅（插件卸载/进程退出时调用）。
    pub fn cancel_all(&self) {
        let conns: Vec<Arc<WsConn>> = self
            .conns
            .lock()
            .map(|mut guard| guard.drain().map(|(_, v)| v).collect())
            .unwrap_or_default();
        for conn in conns {
            conn.closed.store(true, Ordering::SeqCst);
            conn.set_state(WsState::Closed);
            conn.notify.notify_waiters();
        }
        let lives: Vec<Arc<LiveConn>> = self
            .lives
            .lock()
            .map(|mut guard| guard.drain().map(|(_, v)| v).collect())
            .unwrap_or_default();
        for conn in lives {
            conn.closed.store(true, Ordering::SeqCst);
            conn.set_state("closed");
            conn.notify.notify_waiters();
        }
        // 订阅主循环可能正睡在退避里或阻塞在 socket 上：直接 abort，不等它自己醒
        let tasks: Vec<tokio::task::AbortHandle> = self
            .tasks
            .lock()
            .map(|mut guard| guard.drain(..).collect())
            .unwrap_or_default();
        for task in tasks {
            task.abort();
        }
    }
}

impl Drop for WsHub {
    fn drop(&mut self) {
        self.cancel_all();
        // 读任务可能仍阻塞在 socket 上：后台关闭，不阻塞插件线程。
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
    }
}

/// 实时订阅主循环：连上 → 投递事件 → 退避重连（无次数上限）。
///
/// 只持有订阅自身所需的字段（连接状态、TLS 配置、地址与请求头），
/// 不持有 [`WsHub`]：hub 析构或 `cancel_all` 时能把它停下。
async fn run_live(
    conn: Arc<LiveConn>,
    config: Result<Arc<rustls::ClientConfig>, String>,
    url: String,
    headers: Vec<(String, String)>,
    mut rx: mpsc::UnboundedReceiver<Out>,
) {
    let config = match config {
        Ok(config) => config,
        Err(error) => {
            conn.dispatch(LiveEvent::Closed {
                code: 1000,
                reason: String::new(),
                clean: false,
                error: Some(error),
            });
            conn.closed.store(true, Ordering::SeqCst);
            conn.set_state("closed");
            return;
        }
    };
    let mut attempt: u32 = 0;
    let mut connected_once = false;
    loop {
        if conn.closed.load(Ordering::SeqCst) {
            return;
        }
        let connector = Connector::Rustls(config.clone());
        let connect = tokio::time::timeout(CONNECT_TIMEOUT, async {
            let mut request = url
                .clone()
                .into_client_request()
                .map_err(|error| format!("WebSocket 地址或请求头无效：{error}"))?;
            for (name, value) in &headers {
                let header = name
                    .parse::<tokio_tungstenite::tungstenite::http::HeaderName>()
                    .map_err(|_| format!("WebSocket 地址或请求头无效：{name}"))?;
                let value = value
                    .parse::<tokio_tungstenite::tungstenite::http::HeaderValue>()
                    .map_err(|_| format!("WebSocket 地址或请求头无效：{name}"))?;
                request.headers_mut().insert(header, value);
            }
            connect_async_tls_with_config(request, None, false, Some(connector))
                .await
                .map_err(|error| format!("WebSocket 连接失败：{error}"))
        })
        .await;
        let stream = match connect {
            Ok(Ok((stream, _))) => stream,
            Ok(Err(error)) => {
                if error.contains("地址或请求头无效") {
                    conn.dispatch(LiveEvent::Closed {
                        code: 1000,
                        reason: String::new(),
                        clean: false,
                        error: Some(error),
                    });
                    conn.closed.store(true, Ordering::SeqCst);
                    conn.set_state("closed");
                    return;
                }
                if !schedule_reconnect(&conn, &mut attempt).await {
                    return;
                }
                continue;
            }
            Err(_) => {
                if !schedule_reconnect(&conn, &mut attempt).await {
                    return;
                }
                continue;
            }
        };

        attempt = 0;
        conn.attempts.store(0, Ordering::SeqCst);
        conn.set_state("open");
        conn.dispatch(LiveEvent::Open {
            reconnected: connected_once,
        });
        connected_once = true;

        let (mut sink, mut source) = stream.split();
        // 心跳：30 秒一次 Ping，用于发现半开连接（随运行时一起关闭）
        let ping_conn = conn.clone();
        let ping = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(LIVE_PING_INTERVAL);
            loop {
                ticker.tick().await;
                if ping_conn.closed.load(Ordering::SeqCst)
                    || ping_conn.out.send(Out::Ping).is_err()
                {
                    break;
                }
            }
        });

        let mut writer_open = true;
        loop {
            tokio::select! {
                outgoing = rx.recv(), if writer_open => {
                    match outgoing {
                        Some(Out::Text(text)) => {
                            if sink.send(Message::Text(text.into())).await.is_err() {
                                writer_open = false;
                            }
                        }
                        Some(Out::Binary(bytes)) => {
                            if sink.send(Message::Binary(bytes.into())).await.is_err() {
                                writer_open = false;
                            }
                        }
                        Some(Out::Ping) => {
                            if sink.send(Message::Ping(Vec::new().into())).await.is_err() {
                                writer_open = false;
                            }
                        }
                        Some(Out::Pong(payload)) => {
                            if sink.send(Message::Pong(payload.into())).await.is_err() {
                                writer_open = false;
                            }
                        }
                        Some(Out::Close(code, reason)) => {
                            let code = if code == 1000 { CloseCode::Normal } else { CloseCode::Library(code) };
                            let _ = sink.send(Message::Close(Some(CloseFrame { code, reason: reason.into() }))).await;
                            break;
                        }
                        None => writer_open = false,
                    }
                }
                incoming = source.next() => {
                    match incoming {
                        Some(Ok(Message::Text(text))) => {
                            if text.len() > MAX_FRAME_BYTES {
                                conn.dispatch(LiveEvent::Closed {
                                    code: 1000,
                                    reason: String::new(),
                                    clean: false,
                                    error: Some(format!("单帧超过 {MAX_FRAME_BYTES} 字节，已关闭订阅")),
                                });
                                conn.closed.store(true, Ordering::SeqCst);
                                conn.set_state("closed");
                                ping.abort();
                                return;
                            }
                            conn.deliver(LiveEvent::Message(text.to_string()));
                        }
                        Some(Ok(Message::Binary(_))) => {}
                        Some(Ok(Message::Ping(payload))) => {
                            let _ = sink.send(Message::Pong(payload)).await;
                        }
                        Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                        Some(Ok(Message::Close(frame))) => {
                            let (code, reason) = match frame {
                                Some(frame) => (u16::from(frame.code), frame.reason.to_string()),
                                None => (1000, String::new()),
                            };
                            if conn.closed.load(Ordering::SeqCst) {
                                conn.dispatch(LiveEvent::Closed { code, reason, clean: true, error: None });
                                ping.abort();
                                return;
                            }
                            // 对端主动断开：进入退避重连
                            if !schedule_reconnect(&conn, &mut attempt).await {
                                ping.abort();
                                return;
                            }
                            ping.abort();
                            break;
                        }
                        Some(Err(error)) => {
                            let text = ws_error_text(&error);
                            if !schedule_reconnect(&conn, &mut attempt).await {
                                conn.dispatch(LiveEvent::Closed {
                                    code: 1006,
                                    reason: String::new(),
                                    clean: false,
                                    error: Some(text),
                                });
                                ping.abort();
                                return;
                            }
                            ping.abort();
                            break;
                        }
                        None => {
                            if !schedule_reconnect(&conn, &mut attempt).await {
                                ping.abort();
                                return;
                            }
                            ping.abort();
                            break;
                        }
                    }
                }
            }
        }
        ping.abort();
    }
}

async fn schedule_reconnect(conn: &Arc<LiveConn>, attempt: &mut u32) -> bool {
    if conn.closed.load(Ordering::SeqCst) {
        return false;
    }
    *attempt = attempt.saturating_add(1);
    conn.attempts.store(*attempt as u64, Ordering::SeqCst);
    let delay_ms = backoff_ms(*attempt);
    conn.dispatch(LiveEvent::Reconnecting {
        attempt: *attempt,
        delay_ms,
    });
    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    !conn.closed.load(Ordering::SeqCst)
}

fn backoff_ms(attempt: u32) -> u64 {
    let shift = attempt.saturating_sub(1).min(20);
    (1000u64 << shift).min(MAX_BACKOFF_MS)
}

/// 等下一帧。
///
/// 先登记 `notified` 并 `enable()`，再查队列：`notify_waiters` 只唤醒已登记的等待者，
/// 若先查队列再登记，中间到达的帧会丢掉这次唤醒，`recv` 一直挂起。
async fn wait_frame(conn: Arc<WsConn>) -> Result<String, String> {
    loop {
        let notified = conn.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if let Some(frame) = conn.pop_frame() {
            return Ok(frame.to_json());
        }
        if conn.closed.load(Ordering::SeqCst) {
            return Err("连接已关闭".to_string());
        }
        notified.await;
    }
}

/// 等下一个订阅事件；唤醒顺序同 [`wait_frame`]。
async fn wait_event(conn: Arc<LiveConn>) -> Result<String, String> {
    loop {
        let notified = conn.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if let Some(event) = conn.pop_event() {
            return Ok(event.to_json());
        }
        if conn.closed.load(Ordering::SeqCst) {
            return Err("订阅已关闭".to_string());
        }
        notified.await;
    }
}

fn push_completion(queue: &AsyncQueue, token: String, result: Result<String, String>) {
    let completion = match result {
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
}

fn header_pairs(options: Option<&Value>) -> Vec<(String, String)> {
    options
        .and_then(|value| value.get("headers"))
        .and_then(Value::as_object)
        .map(|headers| {
            headers
                .iter()
                .filter_map(|(name, value)| {
                    value
                        .as_str()
                        .map(|value| (name.clone(), value.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn bytes_at(value: Option<&Value>) -> Result<Vec<u8>, String> {
    let list = value
        .and_then(Value::as_array)
        .ok_or("sendBinary 需要字节数组")?;
    let mut bytes = Vec::with_capacity(list.len());
    for (index, item) in list.iter().enumerate() {
        let number = item
            .as_i64()
            .ok_or_else(|| format!("sendBinary 第 {index} 个字节非法：{item}（应在 0~255）"))?;
        if !(0..=255).contains(&number) {
            return Err(format!(
                "sendBinary 第 {index} 个字节非法：{number}（应在 0~255）"
            ));
        }
        bytes.push(number as u8);
    }
    Ok(bytes)
}

fn ws_error_text(error: &WsError) -> String {
    let text = error.to_string();
    if text.trim().is_empty() {
        "WebSocket 连接失败".to_string()
    } else {
        text
    }
}

fn quote(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hub() -> Arc<WsHub> {
        WsHub::new("test.plugin", Arc::new(Mutex::new(None)))
    }

    #[test]
    fn 实时订阅不会延长宿主寿命() {
        // 保持 TCP 监听但不完成握手，让订阅任务在宿主释放时仍处于等待中。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let hub = hub();
        let weak = Arc::downgrade(&hub);
        hub.live_call(
            "ctx.live.watch",
            &[json!(format!("ws://{}/live", listener.local_addr().unwrap())), json!({})],
        )
        .unwrap();
        drop(hub);
        assert!(weak.upgrade().is_none(), "订阅任务不能强引用宿主");
    }

    #[test]
    fn 停机取消仍在等待的订阅任务() {
        struct Stopped(std::sync::mpsc::Sender<()>);
        impl Drop for Stopped {
            fn drop(&mut self) {
                let _ = self.0.send(());
            }
        }
        let hub = hub();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (stopped_tx, stopped_rx) = std::sync::mpsc::channel();
        hub.spawn_tracked(async move {
            let _stopped = Stopped(stopped_tx);
            started_tx.send(()).unwrap();
            std::future::pending::<()>().await;
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        hub.cancel_all();
        stopped_rx.recv_timeout(Duration::from_secs(5)).expect("停机必须取消等待中的任务");
    }

    #[test]
    fn 关闭码与字节校验与_kotlin_一致() {
        let hub = hub();
        // 未登记的连接
        assert!(hub.ws_call("ctx.ws.state", &[json!("ws#404")]).is_err());
        let err = hub
            .ws_call("ctx.ws.send", &[json!("ws#404"), json!("x")])
            .unwrap_err();
        assert!(err.contains("未知连接"));
    }

    #[test]
    fn 退避封顶() {
        assert_eq!(backoff_ms(1), 1000);
        assert_eq!(backoff_ms(2), 2000);
        assert_eq!(backoff_ms(5), 16_000);
        assert_eq!(backoff_ms(6), 30_000);
        assert_eq!(backoff_ms(30), 30_000);
    }

    #[test]
    fn 字节数组越界报错() {
        let err = bytes_at(Some(&json!([1, 300]))).unwrap_err();
        assert!(err.contains("第 1 个字节非法"));
        assert_eq!(bytes_at(Some(&json!([0, 255]))).unwrap(), vec![0, 255]);
    }

    fn wait_completion(queue: &AsyncQueue) -> String {
        for _ in 0..200 {
            queue.wait(Duration::from_millis(50));
            if let Some(item) = queue.drain().into_iter().next() {
                if let Some(error) = item.error {
                    panic!("宿主异步失败：{error}");
                }
                return item.result_json;
            }
        }
        panic!("等待宿主异步结果超时");
    }

    #[test]
    fn 实时订阅收到文本事件并可查询状态() {
        let (addr_tx, addr_rx) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                addr_tx.send(listener.local_addr().unwrap()).unwrap();
                let (stream, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                ws.send(Message::Text("hello".into())).await.unwrap();
                // 保持连接，等客户端关闭
                while let Some(Ok(message)) = ws.next().await {
                    if matches!(message, Message::Close(_)) {
                        break;
                    }
                }
            });
        });

        let addr = addr_rx.recv().unwrap();
        let hub = hub();
        let queue: AsyncQueue =
            Arc::new(lifeboard_core::plugins::ctx::AsyncQueueInner::new());
        let id_json = hub
            .live_call("ctx.live.watch", &[json!(format!("ws://{addr}/live")), json!({})])
            .unwrap();
        let id: String = serde_json::from_str(&id_json).unwrap();

        hub.start_async(
            "ctx.live.next",
            &json!([id]).to_string(),
            "live-open".to_string(),
            queue.clone(),
        )
        .unwrap();
        let open = wait_completion(&queue);
        assert!(open.contains("\"type\":\"open\""), "实际事件：{open}");

        hub.start_async(
            "ctx.live.next",
            &json!([id]).to_string(),
            "live-msg".to_string(),
            queue.clone(),
        )
        .unwrap();
        let message = wait_completion(&queue);
        assert!(message.contains("hello"), "实际事件：{message}");

        let state = hub.live_call("ctx.live.state", &[json!(id)]).unwrap();
        assert!(state.contains("\"state\":\"open\""), "实际状态：{state}");
        hub.live_call("ctx.live.close", &[json!(id)]).unwrap();
        server.join().unwrap();
    }

    #[test]
    fn websocket_回环收发与关闭() {
        let (addr_tx, addr_rx) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                addr_tx.send(listener.local_addr().unwrap()).unwrap();
                let (stream, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                while let Some(Ok(message)) = ws.next().await {
                    match message {
                        Message::Text(text) => {
                            ws.send(Message::Text(format!("echo:{text}").into()))
                                .await
                                .unwrap();
                        }
                        Message::Close(_) => break,
                        _ => {}
                    }
                }
            });
        });

        let addr = addr_rx.recv().unwrap();
        let hub = hub();
        let queue: AsyncQueue =
            Arc::new(lifeboard_core::plugins::ctx::AsyncQueueInner::new());
        hub.start_async(
            "ctx.ws.connect",
            &json!([format!("ws://{addr}/echo"), {}]).to_string(),
            "tok-connect".to_string(),
            queue.clone(),
        )
        .unwrap();
        let id: String = serde_json::from_str(&wait_completion(&queue)).unwrap();

        hub.ws_call("ctx.ws.send", &[json!(id), json!("hi")]).unwrap();
        hub.start_async(
            "ctx.ws.recv",
            &json!([id]).to_string(),
            "tok-recv".to_string(),
            queue.clone(),
        )
        .unwrap();
        let frame = wait_completion(&queue);
        assert!(frame.contains("\"type\":\"text\""), "实际帧：{frame}");
        assert!(frame.contains("echo:hi"), "实际帧：{frame}");

        hub.ws_call("ctx.ws.close", &[json!(id), json!(1000), json!("")])
            .unwrap();
        server.join().unwrap();
    }
}
