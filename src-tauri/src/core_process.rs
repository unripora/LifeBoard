//! Kotlin 核心子进程监管：启动、NDJSON 双向通信、崩溃回收（Phase 3.2）。
//!
//! 设计要点：
//! - Rust 只按 `prepareCore` 产出的 classpath 清单直接启动 `java + CoreMain`，
//!   不经过 Gradle，也不把 Gradle 的输出当协议管道；
//! - stdout 持续读、stderr 持续排空，绝不阻塞读线程；
//! - 业务应答按 id 完成 pending；`host_request` 在新任务里处理，不占用读线程；
//! - Windows 用 Job Object 覆盖父进程被强杀的回收。

use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout};
use tokio::sync::{oneshot, Mutex as AsyncMutex, Notify};

use crate::job::KillOnCloseJob;

/// 壳侧共享状态
#[derive(Default)]
pub struct CoreState {
    /// 当前核心进程；重试/退出时整体替换
    pub process: Mutex<Option<Arc<CoreProcess>>>,
    /// 前端是否完成 `shell_frontend_ready` 握手
    pub frontend_ready: AtomicBool,
    /// 进程代次：每次重启 +1，迟到响应不会完成新进程请求
    pub generation: AtomicU64,
    /// 核心是否已发 `core.ready`
    pub core_ready: AtomicBool,
    /// 前端握手前的业务事件有界缓冲
    pub buffered_events: Mutex<VecDeque<Value>>,
}

const BRIDGE_EVENT: &str = "lifeboard:bridge";
const MAX_BUFFERED_EVENTS: usize = 64;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const SHUTDOWN_WAIT: Duration = Duration::from_secs(5);

/// 一次核心进程及其通信句柄
pub struct CoreProcess {
    stdin: AsyncMutex<ChildStdin>,
    pending: Arc<AsyncMutex<HashMap<String, oneshot::Sender<Value>>>>,
    generation: u64,
    seq: AtomicU64,
    exit_notify: Notify,
    #[cfg(windows)]
    job: Option<KillOnCloseJob>,
}

impl CoreProcess {
    fn new(stdin: ChildStdin, generation: u64, job: Option<KillOnCloseJob>) -> Self {
        Self {
            stdin: AsyncMutex::new(stdin),
            pending: Arc::new(AsyncMutex::new(HashMap::new())),
            generation,
            seq: AtomicU64::new(0),
            exit_notify: Notify::new(),
            #[cfg(windows)]
            job,
        }
    }

    /// 写一行 NDJSON 到核心 stdin（整行串行 + 立即 flush）
    pub async fn write_line(&self, value: &Value) -> Result<(), String> {
        let mut line = serde_json::to_string(value).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("写核心 stdin 失败：{e}"))?;
        stdin
            .flush()
            .await
            .map_err(|e| format!("flush 核心 stdin 失败：{e}"))
    }

    /// 发一次业务请求，返回核心的完整 `{ok,result|error}` 应答
    pub async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = format!(
            "rust-{}-{}",
            self.generation,
            self.seq.fetch_add(1, Ordering::SeqCst) + 1
        );
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id.clone(), tx);

        let message = json!({
            "v": 1,
            "type": "request",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(error) = self.write_line(&message).await {
            self.pending.lock().await.remove(&id);
            return Err(error);
        }

        match tokio::time::timeout(REQUEST_TIMEOUT, rx).await {
            Ok(Ok(response)) => Ok(response),
            Ok(Err(_)) => Err("核心已退出或应答通道关闭".to_string()),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err("CORE_TIMEOUT".to_string())
            }
        }
    }
}

struct Launch {
    java: String,
    classpath: String,
}

/// 启动一个新核心。已有核心会先有序停止。
pub async fn start(app: &AppHandle) -> Result<(), String> {
    stop(app).await;
    let generation = {
        let state = app.state::<CoreState>();
        let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
        state.core_ready.store(false, Ordering::SeqCst);
        generation
    };

    let launch = resolve_launch()?;
    let mut command = tokio::process::Command::new(&launch.java);
    command
        // 内存与线程收敛：默认 G1 会按 1/4 物理内存预留 4.2GB 堆与 240MB CodeCache，
        // 对只做 DB/插件/调度的后台核心没有必要。Serial GC 线程更少、提交内存更低。
        .arg("-Xms32m")
        .arg("-Xmx256m")
        .arg("-Xss512k")
        .arg("-XX:+UseSerialGC")
        .arg("-XX:TieredStopAtLevel=1")
        .arg("-XX:MaxMetaspaceSize=128m")
        .arg("-XX:ReservedCodeCacheSize=48m")
        .arg("-XX:-UsePerfData")
        .arg("-XX:CICompilerCount=2")
        .arg(format!("-Dlifeboard.core.generation={generation}"))
        .arg("-cp")
        .arg(&launch.classpath)
        .arg("com.lifeboard.desktop.core.CoreMainKt")
        .env("LIFEBOARD_CORE_GENERATION", generation.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW：不弹控制台黑框
        command.creation_flags(0x0800_0000);
    }

    let mut child = command
        .spawn()
        .map_err(|e| format!("启动 Java 核心失败：{e}（检查 java 是否在 PATH）"))?;
    let pid = child.id().ok_or_else(|| "无法获取核心 PID".to_string())?;
    #[cfg(windows)]
    let job = match KillOnCloseJob::assign(pid) {
        Ok(job) => Some(job),
        Err(error) => {
            eprintln!("[shell] Job Object 绑定失败（不再兜底强杀回收）：{error}");
            None
        }
    };
    #[cfg(not(windows))]
    let job = None;

    let stdin = child.stdin.take().ok_or("核心 stdin 不可用")?;
    let stdout = child.stdout.take().ok_or("核心 stdout 不可用")?;
    let stderr = child.stderr.take().ok_or("核心 stderr 不可用")?;

    let process = Arc::new(CoreProcess::new(stdin, generation, job));
    {
        let state = app.state::<CoreState>();
        *state.process.lock().unwrap() = Some(process.clone());
    }

    tauri::async_runtime::spawn(read_stdout(app.clone(), process.clone(), stdout));
    tauri::async_runtime::spawn(drain_stderr(stderr));
    tauri::async_runtime::spawn(wait_child(app.clone(), process, child));
    Ok(())
}

/// 有序停止：发 shutdown → 等最多 5s → Job 兜底终止。
pub async fn stop(app: &AppHandle) {
    let process = {
        let state = app.state::<CoreState>();
        let guard = state.process.lock().unwrap();
        let current = guard.clone();
        current
    };
    if let Some(process) = process {
        let _ = process
            .write_line(&json!({ "v": 1, "type": "control", "op": "shutdown" }))
            .await;
        let _ = tokio::time::timeout(SHUTDOWN_WAIT, process.exit_notify.notified()).await;
        #[cfg(windows)]
        if let Some(job) = &process.job {
            job.terminate();
        }
    }
    let state = app.state::<CoreState>();
    *state.process.lock().unwrap() = None;
    state.core_ready.store(false, Ordering::SeqCst);
}

fn resolve_launch() -> Result<Launch, String> {
    let java = std::env::var("LIFEBOARD_JAVA").unwrap_or_else(|_| "java".to_string());
    // 启动脚本用文件路径传 classpath：cmd 的环境变量/`set /p` 放不下 13k 字符，
    // 直接塞 `LIFEBOARD_CORE_CLASSPATH` 会被截断，导致缺 kotlin-stdlib。
    if let Ok(path) = std::env::var("LIFEBOARD_CORE_CLASSPATH_FILE") {
        if let Ok(text) = std::fs::read_to_string(path.trim()) {
            let classpath = text.trim().to_string();
            if !classpath.is_empty() {
                return Ok(Launch { java, classpath });
            }
        }
    }
    if let Ok(classpath) = std::env::var("LIFEBOARD_CORE_CLASSPATH") {
        if !classpath.trim().is_empty() {
            return Ok(Launch { java, classpath });
        }
    }
    // 候选顺序：exe 相对路径（从任意工作目录启动）→ 仓库根相对路径
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("../../../../desktop/build/core/classpath.txt"));
            candidates.push(dir.join("../../../desktop/build/core/classpath.txt"));
            candidates.push(dir.join("desktop/build/core/classpath.txt"));
        }
    }
    candidates.push(PathBuf::from("../desktop/build/core/classpath.txt"));
    candidates.push(PathBuf::from("desktop/build/core/classpath.txt"));

    for candidate in candidates {
        if let Ok(text) = std::fs::read_to_string(&candidate) {
            let classpath = text.trim().to_string();
            if !classpath.is_empty() {
                return Ok(Launch { java, classpath });
            }
        }
    }
    Err("找不到核心 classpath，请先运行 :desktop:prepareCore".to_string())
}

async fn read_stdout(app: AppHandle, process: Arc<CoreProcess>, stdout: ChildStdout) {
    let mut lines = BufReader::new(stdout).lines();
    loop {
        match lines.next_line().await {
            Ok(Some(line)) => {
                if line.trim().is_empty() {
                    continue;
                }
                handle_core_line(&app, &process, &line).await;
            }
            Ok(None) => break,
            Err(error) => {
                eprintln!("[shell] 读核心 stdout 失败：{error}");
                break;
            }
        }
    }
}

async fn handle_core_line(app: &AppHandle, process: &Arc<CoreProcess>, line: &str) {
    let value: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(error) => {
            // 协议污染必须可见；不跳过当作没事
            eprintln!("[shell] 坏协议行（{error}）：{line}");
            return;
        }
    };
    match value.get("type").and_then(Value::as_str) {
        Some("response") => {
            let id = match value.get("id").and_then(Value::as_str) {
                Some(id) => id.to_string(),
                None => return,
            };
            if let Some(tx) = process.pending.lock().await.remove(&id) {
                let _ = tx.send(value);
            } else {
                eprintln!("[shell] 忽略迟到或未知响应：{id}");
            }
        }
        Some("host_request") => {
            // 新任务处理，绝不阻塞读线程
            let process = process.clone();
            let app = app.clone();
            let message = value.clone();
            tauri::async_runtime::spawn(async move {
                let response = crate::host_requests::handle(&app, &message).await;
                if let Err(error) = process.write_line(&response).await {
                    eprintln!("[shell] 回写 host_request 失败：{error}");
                }
            });
        }
        Some("event") => forward_event(app, &value),
        Some("control") => handle_control(app, &value),
        other => eprintln!("[shell] 未知核心消息类型：{other:?}"),
    }
}

fn handle_control(app: &AppHandle, value: &Value) {
    match value.get("op").and_then(Value::as_str) {
        Some("core.ready") => {
            crate::log_line("core: 就绪（core.ready）");
            app.state::<CoreState>()
                .core_ready
                .store(true, Ordering::SeqCst);
        }
        Some("core.fault") => {
            let message = value
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("协议故障");
            eprintln!("[shell] 核心协议故障：{message}");
            crate::commands::emit_core_failed(app, message);
        }
        other => eprintln!("[shell] 未知控制消息：{other:?}"),
    }
}

fn forward_event(app: &AppHandle, value: &Value) {
    let payload = json!({
        "event": value.get("event").cloned().unwrap_or(Value::Null),
        "payload": value.get("payload").cloned().unwrap_or(Value::Null),
    });
    let state = app.state::<CoreState>();
    if state.frontend_ready.load(Ordering::SeqCst) {
        let _ = app.emit_to("main", BRIDGE_EVENT, payload);
        return;
    }
    let mut buffer = state.buffered_events.lock().unwrap();
    if buffer.len() >= MAX_BUFFERED_EVENTS {
        buffer.pop_front();
    }
    buffer.push_back(payload);
}

async fn drain_stderr(mut stderr: ChildStderr) {
    let mut lines = BufReader::new(&mut stderr).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        eprintln!("[core] {line}");
    }
}

async fn wait_child(app: AppHandle, process: Arc<CoreProcess>, mut child: Child) {
    let status = child.wait().await;
    process.exit_notify.notify_waiters();

    // 完成所有等待者，避免 pending 泄漏
    {
        let mut pending = process.pending.lock().await;
        pending.clear();
    }

    {
        let state = app.state::<CoreState>();
        let mut slot = state.process.lock().unwrap();
        if slot.as_ref().map(|p| p.generation) == Some(process.generation) {
            *slot = None;
        }
        state.core_ready.store(false, Ordering::SeqCst);
    }

    eprintln!("[shell] 核心进程退出：{status:?}");
    crate::log_line(&format!("core: 进程退出 {status:?}"));
    crate::commands::emit_core_failed(&app, "核心进程已退出");
}

/// 供调试：当前核心是否已就绪
#[allow(dead_code)]
pub fn is_core_ready(app: &AppHandle) -> bool {
    app.state::<CoreState>().core_ready.load(Ordering::SeqCst)
}

/// 供调试：核心 classpath 文件路径
#[allow(dead_code)]
pub fn classpath_path() -> PathBuf {
    PathBuf::from("../desktop/build/core/classpath.txt")
}
