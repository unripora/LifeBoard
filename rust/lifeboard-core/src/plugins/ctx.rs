//! 插件 `ctx.*` 契约（Phase 4.2）。
//!
//! 函数清单与 Kotlin `JsHostFunctions.ALL` 逐项一致，`types/ctx.d.ts` 是同一契约的
//! TypeScript 声明。分两类：
//!
//! - **同步**：凭据、文件、指标、通知、日志、摘要/编码、会话与流式推送。
//!   直接在宿主线程返回，JS 侧拿到的是普通值。
//! - **异步**：`ctx.http.*` / `ctx.ws.*` / `ctx.live.*`。宿主返回
//!   `<pending:token>`，由 [`AsyncHost`] 在结果就绪后交给 [`AsyncQueue`]，
//!   运行时再用 `resolve_promise` 落地（Promise 语义与 Kotlin 宿主一致）。
//!
//! 平台能力通过 [`CtxBackend`] 注入；未装配的能力如实报错，不伪造成功。

use crate::plugins::dataset::{
    DatasetGrantRequest, DatasetInfo, DatasetPublishRecord, DatasetPublishRequest,
    DatasetPublishResult, DatasetQueryRequest, DatasetQueryResult, DatasetWriteMode,
    DEFAULT_MAX_RECORD_BYTES, DEFAULT_MAX_RECORDS, MAX_PUBLISH_BYTES, MAX_PUBLISH_RECORDS,
    MAX_QUERY_RECORDS,
};
use crate::plugins::metric::{self, MetricAgg, MetricBucket, MetricSample};
use crate::plugins::package::{DatasetConsumption, DatasetDeclaration};
use crate::platform::plugin::{PluginTaskRunRequest, PluginTaskStatus};
use base64::Engine as _;
use md5::Digest;
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// 宿主实际注入给 JS 的 `ctx.*` 函数全集（与 Kotlin 端同一清单）。
pub const CTX_FUNCTIONS: [&str; 70] = [
    // CONTEXT：凭据 / 文件 / 历史指标 / 事件上报 / 通知 / 日志 / id
    "ctx.credentials.get",
    "ctx.credentials.set",
    "ctx.credentials.put",
    "ctx.credentials.remove",
    "ctx.credentials.clear",
    "ctx.files.read",
    "ctx.files.write",
    "ctx.files.readBase64",
    "ctx.files.writeBase64",
    "ctx.files.list",
    "ctx.recentMetrics",
    "ctx.reportRawRecords",
    "ctx.reportMetricQueried",
    "ctx.report",
    "ctx.notify",
    "ctx.metricSeries",
    // 回补历史：宿主逐日采集并登记任务（进度、可取消）
    "ctx.backfill",
    // 宿主驱动任务：插件声明任务，宿主按批调用 `taskStep`
    "ctx.task.run",
    "ctx.task.status",
    "ctx.log.d",
    "ctx.log.i",
    "ctx.log.w",
    "ctx.log.e",
    "ctx.pluginId",
    // HTTP / WS / LIVE：异步
    "ctx.http.get",
    "ctx.http.post",
    "ctx.http.request",
    "ctx.http.form",
    "ctx.http.postForm",
    "ctx.http.lastError",
    "ctx.http.session",
    "ctx.http.setHeader",
    "ctx.http.setUserAgent",
    "ctx.http.setFollowRedirects",
    "ctx.http.cookieGet",
    "ctx.http.cookieSet",
    "ctx.http.cookieRemove",
    "ctx.http.cookieClear",
    "ctx.http.cookieAll",
    "ctx.http.caCertificate",
    "ctx.http.trustCa",
    "ctx.ws.connect",
    "ctx.ws.recv",
    "ctx.ws.send",
    "ctx.ws.sendBinary",
    "ctx.ws.close",
    "ctx.ws.state",
    "ctx.live.watch",
    "ctx.live.next",
    "ctx.live.pause",
    "ctx.live.resume",
    "ctx.live.close",
    "ctx.live.state",
    // CRYPTO / CODEC：纯本地计算
    "ctx.crypto.md5Hex",
    "ctx.crypto.sha1Base64",
    "ctx.crypto.sha256Base64",
    "ctx.crypto.sha256Hex",
    "ctx.crypto.sha256Bytes",
    "ctx.crypto.randomBytes",
    "ctx.codec.base64Encode",
    "ctx.codec.base64Decode",
    "ctx.codec.base64UrlEncode",
    "ctx.codec.base64UrlDecode",
    "ctx.codec.utf8Encode",
    "ctx.codec.utf8Decode",
    // 推送
    "ctx.stream.emit",
    "ctx.session.emit",
    // 数据集总线：provider 发布 / consumer 读取
    "ctx.dataset.publish",
    "ctx.dataset.query",
    "ctx.dataset.info",
];

/// 函数名 → 能力分组，报错时指出「大概是哪个桥接漏了」。
pub fn group_of(name: &str) -> &'static str {
    if name.starts_with("ctx.http.") {
        "HTTP"
    } else if name.starts_with("ctx.ws.") {
        "WS"
    } else if name.starts_with("ctx.stream.") {
        "STREAM"
    } else if name.starts_with("ctx.session.") {
        "SESSION"
    } else if name.starts_with("ctx.live.") {
        "LIVE"
    } else if name.starts_with("ctx.dataset.") {
        "DATASET"
    } else if name.starts_with("ctx.task.") {
        "TASK"
    } else if name.starts_with("ctx.crypto.") || name.starts_with("ctx.codec.") {
        "CRYPTO"
    } else {
        "CONTEXT"
    }
}

/// 是否异步函数。
///
/// 只有**会阻塞在网络 I/O 上**的调用才异步：get/post/request/postForm、
/// WS 的 connect/recv、LIVE 的 next。其余 `ctx.http.*`（session / cookie /
/// header / form / trustCa …）必须同步返回，插件会直接读它们的值。
/// 这类函数由 [`AsyncHost::sync_call`] 在同步路径上提供，仍在 HTTP 宿主里
/// 操作同一份会话表。
pub fn is_async(name: &str) -> bool {
    matches!(
        name,
        "ctx.http.get"
            | "ctx.http.post"
            | "ctx.http.request"
            | "ctx.http.postForm"
            | "ctx.http.caCertificate"
            | "ctx.ws.connect"
            | "ctx.ws.recv"
            | "ctx.live.next"
    )
}

/// 一条原始记录（`ctx.reportRawRecords`）。
#[derive(Debug, Clone)]
pub struct RawRecord {
    pub timestamp: i64,
    pub value: f64,
    pub detail: Option<String>,
}

/// 通知请求。
#[derive(Debug, Clone)]
pub struct NotifyRequest {
    pub id: i32,
    pub title: String,
    pub body: Option<String>,
    pub tag: Option<String>,
}

/// 送达程度，与 Kotlin `DeliveryLevel` 一致。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryLevel {
    None,
    Weak,
    Strong,
}

impl DeliveryLevel {
    pub fn token(self) -> &'static str {
        match self {
            DeliveryLevel::None => "none",
            DeliveryLevel::Weak => "weak",
            DeliveryLevel::Strong => "strong",
        }
    }
}

/// 平台能力注入点。未装配的能力返回明确错误，不静默成功。
pub trait CtxBackend {
    fn credentials_get(&self, _slot: &str) -> Result<Option<String>, String> {
        Err("凭据未装配".to_string())
    }

    fn credentials_set(&self, _slot: &str, _value: Option<&str>) -> Result<(), String> {
        Err("凭据未装配".to_string())
    }

    fn credentials_clear(&self) -> Result<(), String> {
        Err("凭据未装配".to_string())
    }

    fn files_root(&self) -> Option<PathBuf> {
        None
    }

    fn recent_metrics(&self, _key: &str, _days: u32) -> Result<Vec<MetricSample>, String> {
        Err("指标存储未装配".to_string())
    }

    fn report_raw_records(
        &self,
        _key: &str,
        _records: &[RawRecord],
        _date: &str,
    ) -> Result<(), String> {
        Err("指标存储未装配".to_string())
    }

    fn report_metric_queried(&self, _key: &str, _date: &str) -> Result<(), String> {
        Err("指标存储未装配".to_string())
    }

    fn report(&self, _key: &str, _value: f64, _at: &str) -> Result<(), String> {
        Err("指标存储未装配".to_string())
    }

    fn notify(&self, _request: &NotifyRequest) -> Result<DeliveryLevel, String> {
        Err("当前端不支持通知".to_string())
    }

    fn log(&self, level: &str, _plugin_id: &str, message: &str) {
        // 平台日志未装配时退到标准错误：至少不丢，且不假装走了远端日志
        eprintln!("[plugin:{level}] {message}");
    }

    fn emit_stream(&self, _text: &str) {}

    fn emit_session(&self, _payload: &str) {}

    /// 当前采集日期（`YYYY-MM-DD`），`report*` 缺省日期用它。
    fn collect_date(&self) -> String {
        String::new()
    }

    /// 启动宿主侧的历史回补任务，返回任务 id。
    ///
    /// 未支持时返回 `Err`（而不是静默成功）：插件据此回退到自己的分批逻辑，
    /// 避免出现「点了回补、任务环没动静、数据也没动」的假成功。
    fn backfill(&self, _days: u32) -> Result<i64, String> {
        Err("当前宿主不支持回补任务".to_string())
    }

    /// 启动宿主驱动的后台任务，返回任务 id。
    ///
    /// 未支持时返回 `Err`：插件据此回退到详情页进度环，避免出现
    /// 「点了同步、任务环没动静、数据也没动」的假成功。
    fn task_run(&self, _request: &PluginTaskRunRequest) -> Result<i64, String> {
        Err("当前宿主不支持后台任务".to_string())
    }

    /// 读取任务状态；未登记返回 `None`。
    fn task_status(&self, _id: i64) -> Option<PluginTaskStatus> {
        None
    }

    /// 同步的 `ctx.ws.*`（`send` / `sendBinary` / `close` / `state`）。
    ///
    /// 连接表由异步宿主持有；同步调用只在已建立的连接上操作，不阻塞等待握手。
    fn ws_call(&self, _name: &str, _args: &[Value]) -> Result<String, String> {
        Err("WS 未装配".to_string())
    }

    /// 同步的 `ctx.live.*`（`watch` / `pause` / `resume` / `close` / `state`）。
    fn live_call(&self, _name: &str, _args: &[Value]) -> Result<String, String> {
        Err("LIVE 未装配".to_string())
    }

    /// 当前账号实例 id；数据集写入归属与实例消歧都要用它。
    fn instance_id(&self) -> String {
        String::new()
    }

    /// 发布一批记录。未装配时返回明确错误，不伪造成功。
    fn dataset_publish(&self, _request: &DatasetPublishRequest) -> Result<DatasetPublishResult, String> {
        Err("数据集未装配".to_string())
    }

    /// 按游标增量读取；该数据集从未发布过返回 `Ok(None)`。
    fn dataset_query(&self, _request: &DatasetQueryRequest) -> Result<Option<DatasetQueryResult>, String> {
        Err("数据集未装配".to_string())
    }

    fn dataset_info(
        &self,
        _provider_plugin_id: &str,
        _provider_instance_id: &str,
        _dataset_key: &str,
    ) -> Result<Option<DatasetInfo>, String> {
        Err("数据集未装配".to_string())
    }

    /// 某 provider 的某数据集有哪些账号实例发布过，用于省略 `instanceId` 时消歧。
    fn dataset_instances(&self, _provider_plugin_id: &str, _dataset_key: &str) -> Result<Vec<String>, String> {
        Err("数据集未装配".to_string())
    }

    /// 读取授权判定：命中记录且**声明摘要仍一致**才算授权有效。
    ///
    /// 默认返回 `false`：授权体系未装配时一律拒绝，不提供「默认放行」的捷径。
    fn dataset_granted(&self, _request: &DatasetGrantRequest) -> Result<bool, String> {
        Ok(false)
    }
}

/// 异步宿主（HTTP / WS / LIVE）。实现方在结果就绪后把 [`AsyncCompletion`] 放进队列。
pub trait AsyncHost {
    fn start(
        &self,
        name: &str,
        args_json: &str,
        token: String,
        queue: AsyncQueue,
    ) -> Result<(), String>;

    /// 同步取值的 HTTP 辅助函数（session / cookie / header / form 等）。
    ///
    /// 插件会**同步**读这些返回值（例如 `const s = ctx.http.session('gateway')`
    /// 之后立刻用它种 cookie）。若把它们也包成 Promise，插件拿到的是
    /// `[object Promise]`，`cookieAll` 更会变成 `Object.keys(promise) === []`，
    /// 表现为「HTTP 鉴权正常、WebSocket 却 401」。
    ///
    /// 返回 `None` 表示这个函数不是同步能力（走 [`Self::start`]）。
    fn sync_call(&self, _name: &str, _args_json: &str) -> Option<Result<String, String>> {
        None
    }
}

/// 异步结果队列；运行时 `pump` 时逐条落地。
///
/// 带条件变量：插件线程在等宿主异步结果时休眠，宿主完成后唤醒，
/// 避免「宿主线程 push 了但插件线程已经判定没有已完成项」的竞态。
pub struct AsyncQueueInner {
    list: Mutex<Vec<AsyncCompletion>>,
    signal: std::sync::Condvar,
}

impl AsyncQueueInner {
    pub fn new() -> Self {
        Self {
            list: Mutex::new(Vec::new()),
            signal: std::sync::Condvar::new(),
        }
    }

    pub fn push(&self, item: AsyncCompletion) {
        let mut list = lock(&self.list);
        list.push(item);
        self.signal.notify_all();
    }

    /// 取走全部已完成项。
    pub fn drain(&self) -> Vec<AsyncCompletion> {
        let mut list = lock(&self.list);
        std::mem::take(&mut *list)
    }

    /// 等待新的完成项；超时或已有项时返回（调用方重新 drain）。
    pub fn wait(&self, timeout: std::time::Duration) {
        let list = lock(&self.list);
        if !list.is_empty() {
            return;
        }
        let _ = self.signal.wait_timeout(list, timeout);
    }
}

/// 共享队列句柄。
pub type AsyncQueue = std::sync::Arc<AsyncQueueInner>;

/// 一条异步结果。
#[derive(Debug, Clone)]
pub struct AsyncCompletion {
    pub token: String,
    pub result_json: String,
    pub error: Option<String>,
}

/// `ctx.*` 的分发器。
pub struct CtxDispatcher {
    plugin_id: String,
    backend: Box<dyn CtxBackend>,
    async_host: Option<Box<dyn AsyncHost>>,
    async_queue: AsyncQueue,
    /// provider 声明（manifest `datasets`）
    datasets: Vec<DatasetDeclaration>,
    /// consumer 声明（manifest `consumes`）
    consumes: Vec<DatasetConsumption>,
    notify_times: Mutex<Vec<u64>>,
    notify_seq: Mutex<i32>,
    token_seq: Mutex<u64>,
}

impl CtxDispatcher {
    pub fn new(plugin_id: impl Into<String>, backend: Box<dyn CtxBackend>) -> Self {
        Self {
            plugin_id: plugin_id.into(),
            backend,
            async_host: None,
            async_queue: std::sync::Arc::new(AsyncQueueInner::new()),
            datasets: Vec::new(),
            consumes: Vec::new(),
            notify_times: Mutex::new(Vec::new()),
            notify_seq: Mutex::new(0),
            token_seq: Mutex::new(0),
        }
    }

    /// 注入 manifest 的数据集声明：发布按 `datasets` 校验，读取按 `consumes` 校验。
    pub fn with_datasets(
        mut self,
        datasets: Vec<DatasetDeclaration>,
        consumes: Vec<DatasetConsumption>,
    ) -> Self {
        self.datasets = datasets;
        self.consumes = consumes;
        self
    }

    pub fn with_async_host(mut self, host: Box<dyn AsyncHost>) -> Self {
        self.async_host = Some(host);
        self
    }

    pub fn async_queue(&self) -> AsyncQueue {
        self.async_queue.clone()
    }

    pub fn plugin_id(&self) -> &str {
        &self.plugin_id
    }

    /// 同步函数分发。异步函数返回 `None`，由 [`Self::start_async`] 处理。
    pub fn invoke(&self, name: &str, args_json: &str) -> Option<Result<String, String>> {
        if is_async(name) {
            return None;
        }
        // HTTP 辅助函数（session/cookie/header/form…）由 HTTP 宿主同步提供：
        // 它们与网络请求共用同一份会话表，但不能被包成 Promise。
        if let Some(host) = self.async_host.as_ref() {
            if let Some(result) = host.sync_call(name, args_json) {
                return Some(result);
            }
        }
        let args = parse_args(args_json);
        Some(self.invoke_sync(name, &args))
    }

    /// 启动一次异步调用，返回交给 JS 的 `<pending:token>` 文本。
    pub fn start_async(&self, name: &str, args_json: &str) -> Result<String, String> {
        let host = self
            .async_host
            .as_ref()
            .ok_or_else(|| format!("{} 未装配异步宿主", group_of(name)))?;
        let token = self.next_token();
        host.start(name, args_json, token.clone(), self.async_queue.clone())?;
        Ok(format!("<pending:{token}>"))
    }

    fn next_token(&self) -> String {
        let mut seq = lock(&self.token_seq);
        *seq += 1;
        format!("{}:{}:{}", self.plugin_id, now_millis(), *seq)
    }

    fn invoke_sync(&self, name: &str, args: &[Value]) -> Result<String, String> {
        match name {
            "ctx.pluginId" => Ok(quote(&self.plugin_id)),
            "ctx.log.d" | "ctx.log.i" | "ctx.log.w" | "ctx.log.e" => {
                let level = name.rsplit('.').next().unwrap_or("i");
                let tag = string_arg(args, 0).unwrap_or("JsPlugin");
                let message = string_arg(args, 1).unwrap_or("");
                self.backend.log(level, &self.plugin_id, &format!("[{tag}] {message}"));
                Ok("null".to_string())
            }
            _ if name.starts_with("ctx.credentials.") => self.credentials(name, args),
            _ if name.starts_with("ctx.files.") => self.files(name, args),
            _ if name.starts_with("ctx.ws.") => self.backend.ws_call(name, args),
            _ if name.starts_with("ctx.live.") => self.backend.live_call(name, args),
            _ if name.starts_with("ctx.dataset.") => self.dataset(name, args),
            _ if name.starts_with("ctx.crypto.") || name.starts_with("ctx.codec.") => {
                self.crypto(name, args)
            }
            "ctx.recentMetrics" => {
                let key = string_arg(args, 0).ok_or("recentMetrics 需要 metricKey")?;
                let days = int_arg(args, 1, 7).clamp(1, i64::MAX) as u32;
                let samples = self.backend.recent_metrics(key, days)?;
                let list: Vec<Value> = samples
                    .into_iter()
                    .map(|sample| json!({ "date": sample.date, "value": sample.value }))
                    .collect();
                Ok(Value::Array(list).to_string())
            }
            "ctx.metricSeries" => self.metric_series(args),
            "ctx.backfill" => {
                let days = int_arg(args, 0, 30).clamp(1, i64::MAX) as u32;
                let task_id = self.backend.backfill(days)?;
                Ok(task_id.to_string())
            }
            "ctx.task.run" => self.task_run(args),
            "ctx.task.status" => {
                let id = args.first().and_then(Value::as_i64).ok_or("task.status 需要任务 id")?;
                Ok(match self.backend.task_status(id) {
                    Some(status) => json!({
                        "id": status.id,
                        "running": status.running,
                        "done": status.done,
                        "total": status.total,
                        "message": status.message,
                        "failed": status.failed,
                        "cancelled": status.cancelled,
                    })
                    .to_string(),
                    None => "null".to_string(),
                })
            }
            "ctx.reportRawRecords" => self.report_raw_records(args),
            "ctx.reportMetricQueried" => {
                let key = string_arg(args, 0).ok_or("reportMetricQueried 需要 metricKey")?;
                let date = self.date_arg(args, 1);
                self.backend.report_metric_queried(key, &date)?;
                Ok("null".to_string())
            }
            "ctx.report" => {
                let key = string_arg(args, 0).ok_or("report 需要 metricKey")?;
                let value = args.get(1).and_then(Value::as_f64).ok_or("report 的 value 必须是数字")?;
                let date = self.date_arg(args, 2);
                self.backend.report(key, value, &date)?;
                Ok("null".to_string())
            }
            "ctx.notify" => self.notify(args),
            "ctx.stream.emit" => {
                self.backend.emit_stream(args.first().and_then(Value::as_str).unwrap_or(""));
                Ok("null".to_string())
            }
            "ctx.session.emit" => {
                self.backend.emit_session(args.first().and_then(Value::as_str).unwrap_or(""));
                Ok("null".to_string())
            }
            other => Err(format!("unknown host function: {other}")),
        }
    }

    fn credentials(&self, name: &str, args: &[Value]) -> Result<String, String> {
        let slot = string_arg(args, 0).ok_or("凭据槽位不能为空")?;
        match name {
            "ctx.credentials.get" => Ok(match self.backend.credentials_get(slot)? {
                Some(value) => quote(&value),
                None => "null".to_string(),
            }),
            "ctx.credentials.set" => {
                let value = match args.get(1) {
                    None | Some(Value::Null) => None,
                    Some(other) => other.as_str(),
                };
                self.backend.credentials_set(slot, value)?;
                Ok("null".to_string())
            }
            "ctx.credentials.put" => {
                self.backend.credentials_set(slot, Some(string_arg(args, 1).unwrap_or("")))?;
                Ok("null".to_string())
            }
            "ctx.credentials.remove" => {
                self.backend.credentials_set(slot, None)?;
                Ok("null".to_string())
            }
            "ctx.credentials.clear" => {
                self.backend.credentials_clear()?;
                Ok("null".to_string())
            }
            other => Err(format!("unknown host function: {other}")),
        }
    }

    /// `ctx.task.run({ kind, title, total?, unit?, cursor?, budgetMs? })`
    ///
    /// 立即返回 `{ id }`，真正的执行由宿主在独立线程里按批推进。
    fn task_run(&self, args: &[Value]) -> Result<String, String> {
        let options = args
            .first()
            .and_then(Value::as_object)
            .ok_or("task.run 需要选项对象")?;
        let kind = options
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if kind.is_empty() {
            return Err("task.run 需要 kind".to_string());
        }
        let title = options
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let budget_ms = options
            .get("budgetMs")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_TASK_BUDGET_MS)
            .clamp(500, 30_000) as u32;
        let request = PluginTaskRunRequest {
            kind: kind.clone(),
            title: if title.is_empty() { kind } else { title },
            total: options.get("total").and_then(Value::as_i64),
            unit: options.get("unit").and_then(Value::as_str).map(str::to_string),
            cursor: options
                .get("cursor")
                .and_then(Value::as_str)
                .map(str::to_string),
            budget_ms,
        };
        let id = self.backend.task_run(&request)?;
        Ok(json!({ "id": id }).to_string())
    }

    fn files(&self, name: &str, args: &[Value]) -> Result<String, String> {
        if name == "ctx.files.list" {
            let root = self.files_root()?;
            let mut names = Vec::new();
            if let Ok(entries) = std::fs::read_dir(&root) {
                for entry in entries.flatten() {
                    names.push(entry.file_name().to_string_lossy().into_owned());
                }
            }
            names.sort();
            return Ok(Value::Array(names.into_iter().map(Value::String).collect()).to_string());
        }
        let relative = string_arg(args, 0).ok_or("files 需要合法的相对路径")?;
        let file = self.safe_file(relative)?;
        match name {
            "ctx.files.read" => match std::fs::read(&file) {
                Ok(bytes) => Ok(quote(&String::from_utf8_lossy(&bytes))),
                Err(_) => Ok("null".to_string()),
            },
            "ctx.files.write" => {
                write_with_parents(&file, string_arg(args, 1).unwrap_or("").as_bytes())?;
                Ok("null".to_string())
            }
            "ctx.files.readBase64" => match std::fs::read(&file) {
                Ok(bytes) => Ok(quote(&base64::engine::general_purpose::STANDARD.encode(bytes))),
                Err(_) => Ok("null".to_string()),
            },
            "ctx.files.writeBase64" => {
                let text = string_arg(args, 1).unwrap_or("");
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(text)
                    .map_err(|_| "files.writeBase64 的 base64 内容非法".to_string())?;
                write_with_parents(&file, &bytes)?;
                Ok("null".to_string())
            }
            other => Err(format!("unknown host function: {other}")),
        }
    }

    fn crypto(&self, name: &str, args: &[Value]) -> Result<String, String> {
        let bytes = || -> Result<Vec<u8>, String> {
            args.first()
                .and_then(Value::as_array)
                .ok_or_else(|| format!("{name} 需要字节数组"))?
                .iter()
                .map(|item| {
                    let value = item.as_u64().unwrap_or(0);
                    Ok((value & 0xff) as u8)
                })
                .collect()
        };
        let text = || -> Result<String, String> {
            args.first()
                .and_then(Value::as_str)
                .map(|value| value.to_string())
                .ok_or_else(|| format!("{name} 需要字符串"))
        };
        let standard = base64::engine::general_purpose::STANDARD;
        match name {
            "ctx.crypto.md5Hex" => Ok(quote(&hex(&md5::Md5::digest(bytes()?)))),
            "ctx.crypto.sha1Base64" => Ok(quote(&standard.encode(sha1::Sha1::digest(bytes()?)))),
            "ctx.crypto.sha256Base64" => Ok(quote(&standard.encode(Sha256::digest(bytes()?)))),
            "ctx.crypto.sha256Hex" => Ok(quote(&hex(&Sha256::digest(bytes()?)))),
            "ctx.crypto.sha256Bytes" => Ok(bytes_json(&Sha256::digest(bytes()?))),
            "ctx.crypto.randomBytes" => {
                let count = int_arg(args, 0, 0);
                if !(1..=4096).contains(&count) {
                    return Err("randomBytes 的 length 必须在 1~4096".to_string());
                }
                let mut buffer = vec![0u8; count as usize];
                rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut buffer);
                Ok(bytes_json(&buffer))
            }
            "ctx.codec.base64Encode" => Ok(quote(&standard.encode(bytes()?))),
            "ctx.codec.base64Decode" => Ok(bytes_json(&standard.decode(text()?).unwrap_or_default())),
            "ctx.codec.base64UrlEncode" => {
                Ok(quote(&base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes()?)))
            }
            "ctx.codec.base64UrlDecode" => {
                let raw = text()?.trim_end_matches('=').to_string();
                let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .decode(raw)
                    .unwrap_or_default();
                Ok(bytes_json(&decoded))
            }
            "ctx.codec.utf8Encode" => Ok(bytes_json(text()?.as_bytes())),
            "ctx.codec.utf8Decode" => Ok(quote(&String::from_utf8_lossy(&bytes()?))),
            other => Err(format!("unknown host function: {other}")),
        }
    }

    // ---------- 数据集总线 ----------

    fn dataset(&self, name: &str, args: &[Value]) -> Result<String, String> {
        match name {
            "ctx.dataset.publish" => self.dataset_publish(args),
            "ctx.dataset.query" => self.dataset_query(args),
            "ctx.dataset.info" => self.dataset_info(args),
            other => Err(format!("unknown host function: {other}")),
        }
    }

    fn dataset_publish(&self, args: &[Value]) -> Result<String, String> {
        let options = args
            .first()
            .and_then(Value::as_object)
            .ok_or_else(|| dataset_fail("DATASET_INVALID_ARGUMENT", "publish 需要选项对象"))?;

        let key = options.get("key").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let declaration = self
            .datasets
            .iter()
            .find(|item| item.key == key)
            .ok_or_else(|| {
                dataset_fail(
                    "DATASET_NOT_DECLARED",
                    &format!("未在 manifest.datasets 声明数据集 \"{key}\""),
                )
            })?;
        let schema = options.get("schema").and_then(Value::as_i64).unwrap_or(0);
        if schema != declaration.schema {
            return Err(dataset_fail(
                "DATASET_SCHEMA_MISMATCH",
                &format!(
                    "数据集 \"{key}\" 的 schema 是 {}，发布时传的是 {schema}",
                    declaration.schema
                ),
            ));
        }

        let mode = match options
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("upsert")
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "" | "upsert" => DatasetWriteMode::Upsert,
            "replace" => DatasetWriteMode::Replace,
            _ => {
                return Err(dataset_fail(
                    "DATASET_INVALID_ARGUMENT",
                    "publish.mode 只能是 upsert / replace",
                ))
            }
        };

        let records = options
            .get("records")
            .and_then(Value::as_array)
            .ok_or_else(|| dataset_fail("DATASET_INVALID_ARGUMENT", "publish 需要 records 数组"))?;
        if records.len() > MAX_PUBLISH_RECORDS {
            return Err(dataset_fail(
                "DATASET_BATCH_TOO_LARGE",
                &format!(
                    "单次发布最多 {MAX_PUBLISH_RECORDS} 条，本次 {} 条",
                    records.len()
                ),
            ));
        }

        let mut list = Vec::with_capacity(records.len());
        let mut total_bytes = 0usize;
        for (index, item) in records.iter().enumerate() {
            let object = item.as_object().ok_or_else(|| {
                dataset_fail(
                    "DATASET_INVALID_ARGUMENT",
                    &format!("records[{index}] 必须是对象"),
                )
            })?;
            let data = object.get("data").ok_or_else(|| {
                dataset_fail(
                    "DATASET_INVALID_ARGUMENT",
                    &format!("records[{index}].data 缺失或不是 JSON 值"),
                )
            })?;
            let payload = json_text(data);
            total_bytes += payload.as_bytes().len();
            list.push(DatasetPublishRecord {
                id: object.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                timestamp: object.get("at").and_then(Value::as_i64).unwrap_or(0),
                payload,
            });
        }
        if total_bytes > MAX_PUBLISH_BYTES {
            return Err(dataset_fail(
                "DATASET_BATCH_TOO_LARGE",
                &format!("单次发布总大小 {total_bytes} 字节，超过 {MAX_PUBLISH_BYTES}"),
            ));
        }

        let result = self.backend.dataset_publish(&DatasetPublishRequest {
            provider_plugin_id: self.plugin_id.clone(),
            provider_instance_id: self.backend.instance_id(),
            dataset_key: key,
            schema_version: schema,
            mode,
            cursor: options.get("cursor").and_then(Value::as_str).unwrap_or("").to_string(),
            records: list,
            max_records: declaration.max_records.unwrap_or(DEFAULT_MAX_RECORDS),
            max_record_bytes: declaration
                .max_record_bytes
                .unwrap_or(DEFAULT_MAX_RECORD_BYTES),
            retention_days: declaration.retention_days,
        })?;

        Ok(serde_json::json!({
            "accepted": result.accepted,
            "unchanged": result.unchanged,
            "rejected": result.rejected,
            "evicted": result.evicted,
            "lastSeq": result.last_seq,
            "updatedAt": result.updated_at,
        })
        .to_string())
    }

    fn dataset_query(&self, args: &[Value]) -> Result<String, String> {
        let options = args
            .first()
            .and_then(Value::as_object)
            .ok_or_else(|| dataset_fail("DATASET_INVALID_ARGUMENT", "query 需要选项对象"))?;

        let provider = options.get("provider").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let key = options.get("key").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let schema = options.get("schema").and_then(Value::as_i64).unwrap_or(0);
        if provider.is_empty() {
            return Err(dataset_fail("DATASET_INVALID_ARGUMENT", "query 需要 provider"));
        }
        if key.is_empty() {
            return Err(dataset_fail("DATASET_INVALID_ARGUMENT", "query 需要 key"));
        }

        self.require_declaration(&provider, &key, schema, "consumes 声明")?;

        let requested = options
            .get("instanceId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let instance = self
            .resolve_dataset_instance(&provider, &key, &requested)?
            .ok_or_else(|| {
                dataset_fail(
                    "DATASET_INSTANCE_AMBIGUOUS",
                    &format!("{provider}/{key} 存在多个账号实例，请显式传 instanceId"),
                )
            })?;

        if provider != self.plugin_id {
            self.require_granted(&provider, &instance, &key, schema)?;
        }

        let after_seq = options.get("afterSeq").and_then(Value::as_i64).unwrap_or(0).max(0);
        let limit = options
            .get("limit")
            .and_then(Value::as_i64)
            .unwrap_or(DEFAULT_QUERY_LIMIT)
            .clamp(1, MAX_QUERY_RECORDS);

        let result = self
            .backend
            .dataset_query(&DatasetQueryRequest {
                provider_plugin_id: provider.clone(),
                provider_instance_id: instance.clone(),
                dataset_key: key.clone(),
                after_seq,
                limit,
            })?
            .ok_or_else(|| {
                dataset_fail("DATASET_NOT_FOUND", &format!("{provider}/{key} 尚未发布任何数据"))
            })?;

        Ok(serde_json::json!({
            "records": result.records.iter().map(record_json).collect::<Vec<_>>(),
            "nextSeq": result.next_seq,
            "hasMore": result.has_more,
            "hasGap": result.has_gap,
            "earliestSeq": result.earliest_seq,
            "lastSeq": result.last_seq,
            "providerInstanceId": instance,
            "updatedAt": result.updated_at,
        })
        .to_string())
    }

    fn dataset_info(&self, args: &[Value]) -> Result<String, String> {
        let options = args
            .first()
            .and_then(Value::as_object)
            .ok_or_else(|| dataset_fail("DATASET_INVALID_ARGUMENT", "info 需要选项对象"))?;

        let provider = options.get("provider").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let key = options.get("key").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let schema = options.get("schema").and_then(Value::as_i64).unwrap_or(0);
        if provider.is_empty() {
            return Err(dataset_fail("DATASET_INVALID_ARGUMENT", "info 需要 provider"));
        }
        if key.is_empty() {
            return Err(dataset_fail("DATASET_INVALID_ARGUMENT", "info 需要 key"));
        }

        self.require_declaration(&provider, &key, schema, "consumes 声明")?;
        let display_name = if provider == self.plugin_id {
            self.datasets
                .iter()
                .find(|item| item.key == key)
                .and_then(|item| item.display_name.clone())
                .unwrap_or_default()
        } else {
            String::new()
        };

        let requested = options
            .get("instanceId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let instance = self
            .resolve_dataset_instance(&provider, &key, &requested)?
            .ok_or_else(|| {
                dataset_fail(
                    "DATASET_INSTANCE_AMBIGUOUS",
                    &format!("{provider}/{key} 存在多个账号实例，请显式传 instanceId"),
                )
            })?;

        if provider != self.plugin_id {
            self.require_granted(&provider, &instance, &key, schema)?;
        }

        let info = self
            .backend
            .dataset_info(&provider, &instance, &key)?
            .ok_or_else(|| {
                dataset_fail("DATASET_NOT_FOUND", &format!("{provider}/{key} 尚未发布任何数据"))
            })?;

        Ok(serde_json::json!({
            "displayName": display_name,
            "recordCount": info.record_count,
            "totalBytes": info.total_bytes,
            "lastSeq": info.last_seq,
            "earliestSeq": info.earliest_seq,
            "updatedAt": info.updated_at,
            "schema": info.schema_version,
            "providerInstanceId": instance,
        })
        .to_string())
    }

    /// 校验声明：自己按 `datasets`，别人按 `consumes`。
    fn require_declaration(
        &self,
        provider: &str,
        key: &str,
        schema: i64,
        label: &str,
    ) -> Result<(), String> {
        if provider != self.plugin_id {
            let consumption = self
                .consumes
                .iter()
                .find(|item| item.provider == provider && item.key == key)
                .ok_or_else(|| {
                    dataset_fail(
                        "DATASET_NOT_DECLARED",
                        &format!("未在 manifest.consumes 声明 {provider}/{key}"),
                    )
                })?;
            if schema != consumption.schema {
                return Err(dataset_fail(
                    "DATASET_SCHEMA_MISMATCH",
                    &format!(
                        "{label} {provider}/{key} 的 schema 是 {}，传的是 {schema}",
                        consumption.schema
                    ),
                ));
            }
            return Ok(());
        }
        let declaration = self
            .datasets
            .iter()
            .find(|item| item.key == key)
            .ok_or_else(|| {
                dataset_fail(
                    "DATASET_NOT_DECLARED",
                    &format!("未在 manifest.datasets 声明数据集 \"{key}\""),
                )
            })?;
        if schema != declaration.schema {
            return Err(dataset_fail(
                "DATASET_SCHEMA_MISMATCH",
                &format!(
                    "数据集 \"{key}\" 的 schema 是 {}，传的是 {schema}",
                    declaration.schema
                ),
            ));
        }
        Ok(())
    }

    /// 解析实例：自己用当前实例；别人省略时按「默认 → 唯一」消歧，多个则返回 `None`。
    fn resolve_dataset_instance(
        &self,
        provider: &str,
        key: &str,
        requested: &str,
    ) -> Result<Option<String>, String> {
        if provider == self.plugin_id {
            return Ok(Some(self.backend.instance_id()));
        }
        if !requested.is_empty() {
            return Ok(Some(requested.to_string()));
        }
        let instances = self.backend.dataset_instances(provider, key)?;
        if instances.is_empty() || instances.iter().any(|item| item.is_empty()) {
            return Ok(Some(String::new()));
        }
        if instances.len() == 1 {
            return Ok(Some(instances[0].clone()));
        }
        Ok(None)
    }

    fn require_granted(
        &self,
        provider: &str,
        instance: &str,
        key: &str,
        schema: i64,
    ) -> Result<(), String> {
        let granted = self.backend.dataset_granted(&DatasetGrantRequest {
            consumer_plugin_id: self.plugin_id.clone(),
            provider_plugin_id: provider.to_string(),
            provider_instance_id: instance.to_string(),
            dataset_key: key.to_string(),
            schema_version: schema,
        });
        if matches!(granted, Ok(true)) {
            return Ok(());
        }
        // 把授权请求的关键字段拼进消息：宿主界面据此渲染「允许 xxx 读取 yyy」
        let detail = format!("provider={provider} instance=\"{instance}\" key={key} schema={schema}");
        Err(dataset_fail(
            "DATASET_NOT_GRANTED",
            &format!("读取 {provider}/{key} 需要用户授权（{detail}）"),
        ))
    }

    fn metric_series(&self, args: &[Value]) -> Result<String, String> {
        let options = args
            .first()
            .and_then(Value::as_object)
            .ok_or("metricSeries 需要 options 对象")?;
        let key = options
            .get("metricKey")
            .and_then(Value::as_str)
            .ok_or("metricSeries 需要 metricKey")?;
        let days = options
            .get("days")
            .and_then(Value::as_u64)
            .unwrap_or(30)
            .clamp(1, 366) as u32;
        let bucket_raw = options.get("bucket").and_then(Value::as_str).unwrap_or("day");
        if bucket_raw.eq_ignore_ascii_case("hour") {
            return Err("metricSeries 不支持 hour 桶：指标按天聚合，无法还原小时颗粒度".to_string());
        }
        let bucket = MetricBucket::parse(bucket_raw)
            .ok_or("metricSeries 的 bucket 只能是 day/week/month")?;
        let agg = MetricAgg::parse(options.get("agg").and_then(Value::as_str).unwrap_or("avg"))
            .ok_or("metricSeries 的 agg 只能是 avg/min/max/sum/count")?;
        let samples = self.backend.recent_metrics(key, days)?;
        let today = chrono::Local::now().date_naive();
        let points = metric::aggregate(&samples, days, bucket, agg, today);
        let list: Vec<Value> = points
            .into_iter()
            .map(|point| json!({ "label": point.label, "value": point.value }))
            .collect();
        Ok(Value::Array(list).to_string())
    }

    fn report_raw_records(&self, args: &[Value]) -> Result<String, String> {
        let key = string_arg(args, 0).ok_or("reportRawRecords 需要 metricKey")?;
        let records: Vec<RawRecord> = args
            .get(1)
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(|item| {
                        let object = item.as_object()?;
                        Some(RawRecord {
                            timestamp: object.get("timestamp").and_then(Value::as_i64).unwrap_or(0),
                            value: object.get("value").and_then(Value::as_f64).unwrap_or(0.0),
                            detail: object
                                .get("detail")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let date = self.date_arg(args, 2);
        self.backend.report_raw_records(key, &records, &date)?;
        Ok("null".to_string())
    }

    fn notify(&self, args: &[Value]) -> Result<String, String> {
        let options = args
            .first()
            .and_then(Value::as_object)
            .ok_or("notify 需要一个选项对象")?;
        let title = options.get("title").and_then(Value::as_str).unwrap_or("").trim();
        if title.is_empty() {
            return Err("notify 需要 title".to_string());
        }
        let body = options.get("body").and_then(Value::as_str).map(str::to_string);
        let tag = options
            .get("tag")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        if !self.allow_notify() {
            return Ok(json!({ "delivered": "none", "reason": "rate-limited" }).to_string());
        }
        let request = NotifyRequest {
            id: self.notification_id(tag.as_deref()),
            title: title.to_string(),
            body,
            tag,
        };
        let level = self.backend.notify(&request)?;
        Ok(json!({ "delivered": level.token() }).to_string())
    }

    /// 滑动窗口限频：每插件每小时最多 10 条。
    fn allow_notify(&self) -> bool {
        let now = now_millis();
        let mut times = lock(&self.notify_times);
        times.retain(|stamp| now.saturating_sub(*stamp) <= 60 * 60 * 1000);
        if times.len() >= 10 {
            return false;
        }
        times.push(now);
        true
    }

    /// 同 tag 覆盖用稳定哈希；无 tag 用自增序号。取正数，负数在部分 ROM 上行为不一致。
    fn notification_id(&self, tag: Option<&str>) -> i32 {
        let raw = match tag {
            Some(tag) => format!("plugin:{}:{tag}", self.plugin_id),
            None => {
                let mut seq = lock(&self.notify_seq);
                *seq += 1;
                format!("plugin:{}:{}", self.plugin_id, *seq)
            }
        };
        let mut hasher = DefaultHasher::new();
        raw.hash(&mut hasher);
        (hasher.finish() as i32) & i32::MAX
    }

    fn date_arg(&self, args: &[Value], index: usize) -> String {
        string_arg(args, index)
            .map(str::to_string)
            .unwrap_or_else(|| self.backend.collect_date())
    }

    fn files_root(&self) -> Result<PathBuf, String> {
        self.backend
            .files_root()
            .ok_or_else(|| "插件文件目录未装配".to_string())
    }

    /// 只接受包内相对路径；`..`、绝对路径与盘符一律拒绝。
    fn safe_file(&self, relative: &str) -> Result<PathBuf, String> {
        let path = Path::new(relative);
        if path.is_absolute()
            || path
                .components()
                .any(|part| matches!(part, Component::ParentDir | Component::RootDir | Component::Prefix(_)))
        {
            return Err("files 需要合法的相对路径".to_string());
        }
        Ok(self.files_root()?.join(path))
    }
}

fn parse_args(args_json: &str) -> Vec<Value> {
    match serde_json::from_str::<Value>(args_json) {
        Ok(Value::Array(items)) => items,
        Ok(other) => vec![other],
        Err(_) => Vec::new(),
    }
}

/// 取字符串参数：`null` 与纯空白视同缺省（与 Kotlin `stringOrNull` 一致），
/// 但不裁剪内容本身——文件内容与凭据值的首尾空白是有意义的。
fn string_arg<'a>(args: &'a [Value], index: usize) -> Option<&'a str> {
    args.get(index)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
}

fn int_arg(args: &[Value], index: usize, default: i64) -> i64 {
    args.get(index).and_then(Value::as_i64).unwrap_or(default)
}

fn quote(text: &str) -> String {
    Value::String(text.to_string()).to_string()
}

/// `query.limit` 缺省值，与 Kotlin `JsDatasetBridge` 一致。
const DEFAULT_QUERY_LIMIT: i64 = 200;

/// `ctx.task.run` 的单批时间预算缺省值（毫秒）。
const DEFAULT_TASK_BUDGET_MS: u64 = 5_000;

/// 数据集错误统一前缀：`DATASET_XXX: 可读原因`，插件按前缀分支。
fn dataset_fail(code: &str, message: &str) -> String {
    format!("{code}: {message}")
}

/// 一条已落库记录 → 响应对象；`data` 还原成 JSON 值，consumer 直接读字段。
fn record_json(record: &crate::plugins::dataset::DatasetStoredRecord) -> Value {
    json!({
        "seq": record.seq,
        "id": record.id,
        "at": record.timestamp,
        "data": serde_json::from_str::<Value>(&record.payload).unwrap_or(Value::Null),
    })
}

/// `data` → 稳定 JSON 文本；整数统一成无小数点形态（`5.0` 与 `5` 视为同一内容），
/// 否则 provider 每次重发都会分配新 `seq`。
fn json_text(value: &Value) -> String {
    match value {
        Value::Number(number) => {
            if let Some(int) = number.as_i64() {
                int.to_string()
            } else if let Some(uint) = number.as_u64() {
                uint.to_string()
            } else if let Some(float) = number.as_f64() {
                if float.is_finite() && float == (float as i64) as f64 {
                    (float as i64).to_string()
                } else {
                    number.to_string()
                }
            } else {
                number.to_string()
            }
        }
        other => other.to_string(),
    }
}

fn bytes_json(bytes: &[u8]) -> String {
    Value::Array(bytes.iter().map(|value| json!(value)).collect()).to_string()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|value| format!("{value:02x}")).collect()
}

/// 原子写：先写同目录临时文件，再改名覆盖。
///
/// 插件把它当成「状态文件」使用（`sync-state.json` 之类），中途崩溃若留下
/// 半截 JSON，下一次启动只能按「状态损坏」重置，等于丢单。`fs::rename` 在
/// 同一挂载点上是原子替换（Windows 走 `MOVEFILE_REPLACE_EXISTING`），
/// 读到的永远是完整旧值或完整新值。
fn write_with_parents(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建目录失败：{error}"))?;
    }
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "plugin-file".to_string());
    let temp = path.with_file_name(format!(".{file_name}.{}.tmp", std::process::id()));
    std::fs::write(&temp, bytes).map_err(|error| {
        let _ = std::fs::remove_file(&temp);
        format!("写入临时文件失败：{error}")
    })?;
    std::fs::rename(&temp, path).map_err(|error| {
        let _ = std::fs::remove_file(&temp);
        format!("替换文件失败：{error}")
    })
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn lock<T>(value: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    match value.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeBackend {
        root: PathBuf,
        credentials: Mutex<Vec<(String, String)>>,
        notified: Mutex<Vec<NotifyRequest>>,
        logs: Mutex<Vec<String>>,
    }

    impl CtxBackend for FakeBackend {
        fn credentials_get(&self, slot: &str) -> Result<Option<String>, String> {
            Ok(lock(&self.credentials)
                .iter()
                .find(|(key, _)| key == slot)
                .map(|(_, value)| value.clone()))
        }

        fn credentials_set(&self, slot: &str, value: Option<&str>) -> Result<(), String> {
            let mut store = lock(&self.credentials);
            store.retain(|(key, _)| key != slot);
            if let Some(value) = value {
                store.push((slot.to_string(), value.to_string()));
            }
            Ok(())
        }

        fn credentials_clear(&self) -> Result<(), String> {
            lock(&self.credentials).clear();
            Ok(())
        }

        fn files_root(&self) -> Option<PathBuf> {
            Some(self.root.clone())
        }

        fn recent_metrics(&self, _key: &str, _days: u32) -> Result<Vec<MetricSample>, String> {
            // 与聚合使用的「本地今天」对齐，避免测试跨天失败
            Ok(vec![MetricSample {
                date: chrono::Local::now().date_naive().to_string(),
                value: 2.0,
            }])
        }

        fn notify(&self, request: &NotifyRequest) -> Result<DeliveryLevel, String> {
            lock(&self.notified).push(request.clone());
            Ok(DeliveryLevel::Weak)
        }

        fn log(&self, level: &str, _plugin_id: &str, message: &str) {
            lock(&self.logs).push(format!("{level}:{message}"));
        }

        fn collect_date(&self) -> String {
            "2026-11-29".to_string()
        }

        fn task_run(&self, _request: &PluginTaskRunRequest) -> Result<i64, String> {
            Ok(7)
        }

        fn task_status(&self, id: i64) -> Option<PluginTaskStatus> {
            if id != 7 {
                return None;
            }
            Some(PluginTaskStatus {
                id: 7,
                running: true,
                done: 3,
                total: Some(10),
                message: Some("进行中".to_string()),
                failed: false,
                cancelled: false,
            })
        }
    }

    fn dispatcher() -> CtxDispatcher {
        let root = std::env::temp_dir().join(format!("lb-ctx-{}", now_millis()));
        let backend = FakeBackend {
            root,
            credentials: Mutex::new(Vec::new()),
            notified: Mutex::new(Vec::new()),
            logs: Mutex::new(Vec::new()),
        };
        CtxDispatcher::new("com.lifeboard.plugin.demo", Box::new(backend))
    }

    fn sync_ok(dispatcher: &CtxDispatcher, name: &str, args: Value) -> String {
        dispatcher
            .invoke(name, &args.to_string())
            .expect("应为同步函数")
            .expect("同步调用应成功")
    }

    #[test]
    fn 函数清单与分组覆盖一致() {
        assert_eq!(CTX_FUNCTIONS.len(), 70);
        for name in CTX_FUNCTIONS {
            assert!(!group_of(name).is_empty(), "{name} 缺少分组");
        }
        assert_eq!(group_of("ctx.dataset.publish"), "DATASET");
        assert_eq!(group_of("ctx.task.run"), "TASK");
        assert!(is_async("ctx.http.get"));
        assert!(is_async("ctx.live.next"));
        assert!(!is_async("ctx.log.i"));
        assert!(!is_async("ctx.dataset.query"));
    }

    #[test]
    fn 数据集发布与读取先过声明校验() {
        let dispatcher = dispatcher().with_datasets(
            vec![DatasetDeclaration {
                key: "bills".to_string(),
                schema: 1,
                display_name: Some("账单".to_string()),
                retention_days: None,
                max_records: None,
                max_record_bytes: None,
            }],
            vec![],
        );

        // 未声明 key
        let error = dispatcher
            .invoke(
                "ctx.dataset.publish",
                &json!([{ "key": "other", "schema": 1, "records": [] }]).to_string(),
            )
            .unwrap()
            .unwrap_err();
        assert!(error.starts_with("DATASET_NOT_DECLARED"), "实际：{error}");

        // schema 不匹配
        let error = dispatcher
            .invoke(
                "ctx.dataset.publish",
                &json!([{ "key": "bills", "schema": 2, "records": [] }]).to_string(),
            )
            .unwrap()
            .unwrap_err();
        assert!(error.starts_with("DATASET_SCHEMA_MISMATCH"), "实际：{error}");

        // 声明通过但后端未装配：必须明确报错，不能伪造成功
        let error = dispatcher
            .invoke(
                "ctx.dataset.publish",
                &json!([{ "key": "bills", "schema": 1, "records": [] }]).to_string(),
            )
            .unwrap()
            .unwrap_err();
        assert!(error.contains("数据集未装配"), "实际：{error}");

        // 读取他人数据集但未在 consumes 声明
        let error = dispatcher
            .invoke(
                "ctx.dataset.query",
                &json!([{ "provider": "com.other", "key": "bills", "schema": 1 }]).to_string(),
            )
            .unwrap()
            .unwrap_err();
        assert!(error.starts_with("DATASET_NOT_DECLARED"), "实际：{error}");
    }

    #[test]
    fn 异步分类与_kotlin_逐函数一致() {
        assert!(is_async("ctx.ws.connect"));
        assert!(is_async("ctx.ws.recv"));
        assert!(!is_async("ctx.ws.send"));
        assert!(!is_async("ctx.ws.sendBinary"));
        assert!(!is_async("ctx.ws.close"));
        assert!(!is_async("ctx.ws.state"));
        assert!(is_async("ctx.live.next"));
        assert!(!is_async("ctx.live.watch"));
        assert!(!is_async("ctx.live.pause"));
        assert!(!is_async("ctx.live.resume"));
        assert!(!is_async("ctx.live.close"));
        assert!(!is_async("ctx.live.state"));
    }

    #[test]
    fn 编码与摘要语义与宿主一致() {
        let dispatcher = dispatcher();
        let text = "你好";
        let encoded = sync_ok(&dispatcher, "ctx.codec.utf8Encode", json!([text]));
        assert_eq!(encoded, "[228,189,160,229,165,189]");
        let decoded = sync_ok(&dispatcher, "ctx.codec.utf8Decode", json!([[228, 189, 160]]));
        assert_eq!(decoded, "\"你\"");
        let md5 = sync_ok(&dispatcher, "ctx.crypto.md5Hex", json!([[97, 98, 99]]));
        assert_eq!(md5, "\"900150983cd24fb0d6963f7d28e17f72\"");
        let b64 = sync_ok(&dispatcher, "ctx.codec.base64Encode", json!([[1, 2, 3]]));
        assert_eq!(b64, "\"AQID\"");
        let bytes = sync_ok(&dispatcher, "ctx.codec.base64UrlDecode", json!(["AQID"]));
        assert_eq!(bytes, "[1,2,3]");
    }

    #[test]
    fn 凭据与文件读写走注入后端且拒绝目录穿越() {
        let dispatcher = dispatcher();
        sync_ok(&dispatcher, "ctx.credentials.put", json!(["token", "abc"]));
        let value = sync_ok(&dispatcher, "ctx.credentials.get", json!(["token"]));
        assert_eq!(value, "\"abc\"");
        sync_ok(&dispatcher, "ctx.credentials.set", json!(["token", null]));
        assert_eq!(sync_ok(&dispatcher, "ctx.credentials.get", json!(["token"])), "null");

        sync_ok(&dispatcher, "ctx.files.write", json!(["notes/a.txt", "hi"]));
        assert_eq!(sync_ok(&dispatcher, "ctx.files.read", json!(["notes/a.txt"])), "\"hi\"");
        let listed = sync_ok(&dispatcher, "ctx.files.list", json!([]));
        assert!(listed.contains("notes"), "实际：{listed}");
        let escaped = dispatcher
            .invoke("ctx.files.read", &json!(["../../etc/passwd"]).to_string())
            .unwrap();
        assert!(escaped.is_err());
    }

    #[test]
    fn 任务启动与状态查询走注入后端() {
        let dispatcher = dispatcher();
        let started = sync_ok(
            &dispatcher,
            "ctx.task.run",
            json!([{
                "kind": "sync-bills",
                "title": "同步账单",
                "total": 10,
                "unit": "条",
                "budgetMs": 3000
            }]),
        );
        assert_eq!(started, "{\"id\":7}");

        let status = sync_ok(&dispatcher, "ctx.task.status", json!([7]));
        assert!(status.contains("\"running\":true"), "{status}");
        assert!(status.contains("\"done\":3"), "{status}");
        assert!(status.contains("\"total\":10"), "{status}");
        assert_eq!(sync_ok(&dispatcher, "ctx.task.status", json!([99])), "null");

        let error = dispatcher
            .invoke("ctx.task.run", &json!([{}]).to_string())
            .unwrap()
            .unwrap_err();
        assert!(error.contains("kind"), "{error}");
    }

    #[test]
    fn 文件写入原子替换且不残留临时文件() {
        let dispatcher = dispatcher();
        sync_ok(&dispatcher, "ctx.files.write", json!(["state.json", "{\"a\":1}"]));
        sync_ok(&dispatcher, "ctx.files.write", json!(["state.json", "{\"a\":2}"]));
        assert_eq!(sync_ok(&dispatcher, "ctx.files.read", json!(["state.json"])), "\"{\\\"a\\\":2}\"");

        let listed = sync_ok(&dispatcher, "ctx.files.list", json!([]));
        assert!(!listed.contains(".tmp"), "临时文件不应残留：{listed}");
    }

    #[test]
    fn 通知限频同标签覆盖与返回送达程度() {
        let dispatcher = dispatcher();
        for _ in 0..10 {
            let result = sync_ok(&dispatcher, "ctx.notify", json!([{ "title": "t", "tag": "sync" }]));
            assert!(result.contains("\"weak\""), "实际：{result}");
        }
        let limited = sync_ok(&dispatcher, "ctx.notify", json!([{ "title": "t", "tag": "sync" }]));
        assert!(limited.contains("rate-limited"), "实际：{limited}");
    }

    #[test]
    fn 指标查询按天聚合() {
        let dispatcher = dispatcher();
        let series = sync_ok(
            &dispatcher,
            "ctx.metricSeries",
            json!([{ "metricKey": "STEP", "days": 2, "bucket": "day", "agg": "sum" }]),
        );
        assert!(series.contains("\"value\":2.0"), "实际：{series}");
        let error = dispatcher
            .invoke("ctx.metricSeries", &json!([{ "metricKey": "STEP", "bucket": "hour" }]).to_string())
            .unwrap();
        assert!(error.is_err());
    }

    #[test]
    fn 未注册的异步函数返回挂起标记() {
        let dispatcher = dispatcher();
        let error = dispatcher
            .start_async("ctx.http.get", "[]")
            .unwrap_err();
        assert!(error.contains("未装配异步宿主"), "实际：{error}");
    }
}
