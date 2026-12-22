//! `PluginInvoker` + `PluginDetailStore` 的桌面实现。
//!
//! 只负责「调插件 → 按 `JsTypeConverter` 解析 → 写库/回填」，
//! 不重复实现桥方法编排（那些在核心 `PluginService` / `plugin_auth` 里）。

use super::PluginRegistry;
use chrono::Local;
use lifeboard_core::platform::plugin::{
    ActionResult, AuthState, CollectOutcome, LoginField, LoginResult, PluginDetailStore,
    PluginHealth, PluginInvoker, PluginRawGroup, PluginRawPage, PluginScope,
    PluginTaskStepRequest, PluginTaskStepResult, RawRecord,
};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 健康度缓存有效期：插件页与详情页会反复读它，而 `health()` 可能带网络探测。
/// 采集/登录/动作会主动失效，所以 30 秒只挡住“连点几次页面”的重复探活。
const HEALTH_CACHE_TTL: Duration = Duration::from_secs(30);

/// 桌面插件调用器。
pub struct DesktopInvoker {
    registry: Arc<PluginRegistry>,
    health_cache: Mutex<HashMap<String, (Instant, PluginHealth)>>,
}

impl DesktopInvoker {
    pub fn new(registry: Arc<PluginRegistry>) -> Self {
        Self {
            registry,
            health_cache: Mutex::new(HashMap::new()),
        }
    }

    /// 采集/登录/动作之后健康度可能变化，主动清掉缓存。
    fn invalidate_health(&self, scope: &PluginScope) {
        if let Ok(mut cache) = self.health_cache.lock() {
            cache.remove(&scope.key());
        }
    }

    fn call(&self, scope: &PluginScope, function: &str, args: Value) -> Result<Value, String> {
        let worker = self.registry.worker_for(scope)?;
        let started = std::time::Instant::now();
        let output = worker.call(function, &args.to_string())?;
        let elapsed = started.elapsed();
        if elapsed.as_millis() >= 200 {
            crate::log_line(&format!(
                "plugin-call: {}.{function} {} ms",
                scope.key(),
                elapsed.as_millis()
            ));
        }
        serde_json::from_str(&output).map_err(|_| format!("{function} 返回的不是合法 JSON"))
    }

    fn now_millis() -> i64 {
        chrono::Utc::now().timestamp_millis()
    }
}

impl PluginInvoker for DesktopInvoker {
    fn health(&self, scope: &PluginScope) -> Option<PluginHealth> {
        let cache_key = scope.key();
        if let Ok(cache) = self.health_cache.lock() {
            if let Some((at, value)) = cache.get(&cache_key) {
                if at.elapsed() < HEALTH_CACHE_TTL {
                    return Some(value.clone());
                }
            }
        }
        let value = if let Ok(value) = self.call(scope, "health", json!([])) {
            let object = value.as_object();
            let status = object
                .and_then(|map| map.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let message = object
                .and_then(|map| map.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            match status {
                "healthy" => PluginHealth::Healthy,
                "broken" => PluginHealth::Broken { message },
                _ => PluginHealth::Degraded { message },
            }
        } else {
            self.stored_health(scope)?
        };
        if let Ok(mut cache) = self.health_cache.lock() {
            cache.insert(cache_key, (Instant::now(), value.clone()));
        }
        Some(value)
    }

    fn auth_state(&self, scope: &PluginScope) -> Option<AuthState> {
        let value = self.call(scope, "authState", json!([])).ok()?;
        let object = value.as_object()?;
        let state = object.get("state").and_then(Value::as_str).unwrap_or("");
        Some(match state {
            "loggedIn" => AuthState::LoggedIn {
                account_name: object
                    .get("accountName")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            },
            "expired" => AuthState::Expired {
                message: object
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            },
            _ => AuthState::LoggedOut,
        })
    }

    fn detail_ui(&self, scope: &PluginScope) -> Option<Value> {
        self.call(scope, "detailUi", json!([]))
            .ok()
            .filter(|value| !value.is_null())
    }

    fn header_ui(&self, scope: &PluginScope) -> Option<Value> {
        // 未实现 headerUi 的插件会调用失败；这里按「没有卡片」处理，不向上报错
        self.call(scope, "headerUi", json!([]))
            .ok()
            .filter(|value| value.is_array())
    }

    fn collect_now(&self, scope: &PluginScope) -> CollectOutcome {
        let date = Local::now().date_naive().to_string();
        self.collect_for_date(scope, &date)
    }

    fn collect_date(&self, scope: &PluginScope, date: &str) -> CollectOutcome {
        self.collect_for_date(scope, date)
    }

    fn supports_collect_date(&self) -> bool {
        true
    }

    fn login(
        &self,
        scope: &PluginScope,
        intent: &str,
        values: &std::collections::BTreeMap<String, String>,
    ) -> LoginResult {
        self.invalidate_health(scope);
        let inputs: Map<String, Value> = values
            .iter()
            .map(|(key, value)| (key.clone(), Value::String(value.clone())))
            .collect();
        // 核心传大写意图，插件契约是小写（与 Kotlin `LoginIntent.name.lowercase()` 一致）
        let args = json!([
            Value::Object(inputs),
            json!({ "intent": intent.to_ascii_lowercase() })
        ]);
        let value = match self.call(scope, "login", args) {
            Ok(value) => value,
            Err(message) => return LoginResult::Failure { message },
        };
        let object = value.as_object();
        let kind = object
            .and_then(|map| map.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        match kind {
            "success" => LoginResult::Success,
            "needInput" => {
                let fields = object
                    .and_then(|map| map.get("fields"))
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| {
                                let item = item.as_object()?;
                                Some(LoginField {
                                    name: item.get("name")?.as_str()?.to_string(),
                                    display_name: item
                                        .get("displayName")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string(),
                                    secret: item
                                        .get("secret")
                                        .and_then(Value::as_bool)
                                        .unwrap_or(false),
                                    hint: item
                                        .get("hint")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string(),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                LoginResult::NeedInput {
                    prompt: object
                        .and_then(|map| map.get("prompt"))
                        .and_then(Value::as_str)
                        .unwrap_or("需要登录")
                        .to_string(),
                    fields,
                    captcha_image: object
                        .and_then(|map| map.get("captchaImage"))
                        .and_then(Value::as_str)
                        .map(str::to_string),
                }
            }
            _ => LoginResult::Failure {
                message: object
                    .and_then(|map| map.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("登录失败")
                    .to_string(),
            },
        }
    }

    fn logout(&self, scope: &PluginScope) {
        self.invalidate_health(scope);
        let _ = self.call(scope, "logout", json!([]));
    }

    fn action(&self, scope: &PluginScope, action_id: &str, value: Option<&str>) -> ActionResult {
        self.invalidate_health(scope);
        let args = json!([action_id, value]);
        match self.call(scope, "onAction", args) {
            Ok(output) => {
                // 插件契约（plugin-contract.d.ts）的返回是
                // `{"type":"showMessage","text":..}` / `{"type":"refreshUi","nodes":..}`。
                // Kotlin 侧 JsTypeConverter.toActionResult 已按这个形状解析；
                // 这里早期只读 `message` 字段，于是插件返回的提示在桌面端被静默丢掉
                // （典型表现：「当前平台不支持扫码」这类说明永远看不到）。
                // 两种形状都认，`message` 保留给旧插件。
                let object = output.as_object();
                let kind = object
                    .and_then(|map| map.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let field = if kind == "showMessage" { "text" } else { "message" };
                let message = object
                    .and_then(|map| map.get(field))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if message.is_empty() {
                    // refreshUi 无需在这里解析节点：前端收到 ok 后会重拉 detailUi，
                    // 与 Kotlin 侧的行为一致
                    ActionResult::Done
                } else {
                    ActionResult::ShowMessage(message.to_string())
                }
            }
            Err(message) => ActionResult::Failed(message),
        }
    }

    fn submit_session(&self, scope: &PluginScope, _key: &str, text: &str) -> bool {
        // 插件契约 `sessionEvent(event)` 读的是 `event.payload`（Kotlin 同形）。
        // 早期这里发的是 `text` 字段，插件拿不到正文、当成空输入直接返回，
        // 表现就是「点了发送没反应」。
        let args = json!([{ "type": "submit", "payload": text }]);
        self.call(scope, "sessionEvent", args).is_ok()
    }

    fn supports_task_step(&self) -> bool {
        true
    }

    /// 任务结束即销毁任务专用运行时，避免线程/内存残留。
    fn task_finished(&self, scope: &PluginScope, task_id: i64) {
        self.registry.release_task_worker(scope, task_id);
        self.invalidate_health(scope);
    }

    /// 调用插件导出的 `taskStep(request)`。
    ///
    /// 使用任务专用运行时（与详情/健康度等交互运行时隔离）：
    /// 任务里的长同步/网络调用不再占用交互线程；任务结束或取消后由
    /// [`Self::task_finished`] 回收。
    fn task_step(
        &self,
        scope: &PluginScope,
        request: &PluginTaskStepRequest,
    ) -> Result<PluginTaskStepResult, String> {
        let args = json!([{
            "taskId": request.task_id,
            "kind": request.kind,
            "cursor": request.cursor,
            "done": request.done,
            "total": request.total,
            "budgetMs": request.budget_ms,
        }]);
        let worker = self.registry.task_worker_for(scope, request.task_id)?;
        let started = Instant::now();
        let output = worker.call("taskStep", &args.to_string())?;
        if started.elapsed().as_millis() >= 200 {
            crate::log_line(&format!(
                "plugin-call: {}.taskStep {} ms",
                scope.key(),
                started.elapsed().as_millis()
            ));
        }
        let value: Value = serde_json::from_str(&output)
            .map_err(|_| "taskStep 返回的不是合法 JSON".to_string())?;
        let object = value
            .as_object()
            .ok_or_else(|| "taskStep 返回的不是对象".to_string())?;
        Ok(PluginTaskStepResult {
            cursor: object
                .get("cursor")
                .and_then(Value::as_str)
                .map(str::to_string),
            done: object.get("done").and_then(Value::as_i64),
            message: object
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string),
            finished: object
                .get("finished")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            failed: object
                .get("failed")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }
}

impl PluginDetailStore for DesktopInvoker {
    fn raw_records(&self, scope: &PluginScope, from: Option<&str>, to: &str) -> PluginRawPage {
        let entry = self.registry.find(&scope.plugin_id);
        let metrics = entry.as_ref().map(|item| item.metrics.clone()).unwrap_or_default();
        let plugin_id_owned = scope.plugin_id.clone();
        let instance_id_owned = scope.instance_id.clone();
        let from = from.map(str::to_string);
        let to = to.to_string();

        let result = self.registry.db().with_writer(|conn| {
            let mut available: Option<(String, String)> = None;
            {
                let mut stmt = conn
                    .prepare(
                        "SELECT MIN(date), MAX(date) FROM plugin_raw_record \
                         WHERE pluginId = ? AND instanceId = ?",
                    )
                    .map_err(|error| error.to_string())?;
                let mut rows = stmt
                    .query((plugin_id_owned.as_str(), instance_id_owned.as_str()))
                    .map_err(|error| error.to_string())?;
                if let Some(row) = rows.next().map_err(|error| error.to_string())? {
                    let min: Option<String> = row.get(0).map_err(|e| e.to_string())?;
                    let max: Option<String> = row.get(1).map_err(|e| e.to_string())?;
                    if let (Some(min), Some(max)) = (min, max) {
                        available = Some((min, max));
                    }
                }
            }
            if available.is_none() {
                return Ok(PluginRawPage::default());
            }
            let lower = from.unwrap_or_else(|| "0000-00-00".to_string());
            let mut stmt = conn
                .prepare(
                    "SELECT metricKey, timestamp, value, detail FROM plugin_raw_record \
                     WHERE pluginId = ? AND instanceId = ? AND date >= ? AND date <= ? \
                     ORDER BY metricKey ASC, timestamp ASC, seq ASC",
                )
                .map_err(|error| error.to_string())?;
            let mut rows = stmt
                .query((
                    plugin_id_owned.as_str(),
                    instance_id_owned.as_str(),
                    lower.as_str(),
                    to.as_str(),
                ))
                .map_err(|error| error.to_string())?;
            let mut groups: Vec<PluginRawGroup> = Vec::new();
            while let Some(row) = rows.next().map_err(|error| error.to_string())? {
                let metric_key: String = row.get(0).map_err(|e| e.to_string())?;
                let timestamp: i64 = row.get(1).map_err(|e| e.to_string())?;
                let value: f64 = row.get(2).map_err(|e| e.to_string())?;
                let detail: String = row.get(3).map_err(|e| e.to_string())?;
                let (display_name, unit) = metrics
                    .iter()
                    .find(|spec| spec.metric_key == metric_key)
                    .map(|spec| (spec.display_name.clone(), spec.unit.clone()))
                    .unwrap_or((metric_key.clone(), String::new()));
                match groups.last_mut() {
                    Some(group) if group.metric_key == metric_key => {
                        group.records.push(RawRecord {
                            timestamp,
                            value,
                            detail,
                        });
                    }
                    _ => groups.push(PluginRawGroup {
                        metric_key: metric_key.clone(),
                        display_name,
                        unit,
                        records: vec![RawRecord {
                            timestamp,
                            value,
                            detail,
                        }],
                    }),
                }
            }
            Ok(PluginRawPage {
                groups,
                available,
            })
        });
        result.unwrap_or_default()
    }
}

impl DesktopInvoker {
    fn stored_health(&self, scope: &PluginScope) -> Option<PluginHealth> {
        let entry = self.registry.find(&scope.plugin_id)?;
        let first = entry.metrics.first()?;
        let source = format!("PLUGIN_{}:{}", scope.plugin_id, first.metric_key);
        let instance_id = scope.instance_id.clone();
        self.registry
            .db()
            .with_writer(|conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT healthy, message FROM source_health \
                         WHERE sourceType = ? AND instanceId = ?",
                    )
                    .map_err(|error| error.to_string())?;
                let mut rows = stmt
                    .query((source.as_str(), instance_id.as_str()))
                    .map_err(|error| error.to_string())?;
                match rows.next().map_err(|error| error.to_string())? {
                    Some(row) => {
                        let healthy: i64 = row.get(0).map_err(|e| e.to_string())?;
                        let message: String = row.get(1).map_err(|e| e.to_string())?;
                        Ok(Some(if healthy != 0 {
                            PluginHealth::Healthy
                        } else {
                            PluginHealth::Degraded { message }
                        }))
                    }
                    None => Ok(None),
                }
            })
            .ok()
            .flatten()
    }

    fn metric_specs(&self, plugin_id: &str) -> Vec<lifeboard_core::plugins::package::MetricSpec> {
        self.registry
            .find(plugin_id)
            .map(|entry| entry.metrics)
            .unwrap_or_default()
    }

    /// 采集指定日期的一天。
    ///
    /// 常规同步与历史回补共用这里。日期必须一路带到写库：
    /// 早先写库固定用「今天」，回补历史时指标会全部落到今天。
    fn collect_for_date(&self, scope: &PluginScope, date: &str) -> CollectOutcome {
        self.invalidate_health(scope);
        if let Ok(worker) = self.registry.worker_for(scope) {
            worker.set_collect_date(date);
        }
        let value = match self.call(scope, "fetch", json!([date])) {
            Ok(value) => value,
            Err(reason) => return CollectOutcome::Failed { reason },
        };
        match FetchResult::parse(&value) {
            FetchResult::Success(metrics) => {
                let written = self.write_metrics(scope, date, &metrics);
                self.record_health(scope, true, "");
                CollectOutcome::Success { written }
            }
            FetchResult::Empty => {
                self.record_health(scope, true, "");
                CollectOutcome::NoData
            }
            FetchResult::NotLoggedIn => CollectOutcome::NotLoggedIn,
            FetchResult::Temporary(reason) => {
                self.record_health(scope, false, &reason);
                CollectOutcome::Failed { reason }
            }
            FetchResult::Failure(reason) => {
                self.record_health(scope, false, &reason);
                CollectOutcome::Failed { reason }
            }
        }
    }

    /// 写指标与元数据，返回实际写入的指标数。
    fn write_metrics(&self, scope: &PluginScope, date: &str, metrics: &BTreeMap<String, f64>) -> i64 {
        let specs = self.metric_specs(&scope.plugin_id);
        let now = Self::now_millis();
        let plugin_id = scope.plugin_id.clone();
        let instance_id = scope.instance_id.clone();
        let _ = self.registry.db().with_writer(|conn| {
            for (key, value) in metrics {
                let Some(spec) = specs.iter().find(|spec| &spec.metric_key == key) else {
                    eprintln!("[plugin] {plugin_id} 上报了未声明的指标 {key}，已丢弃");
                    continue;
                };
                let source = format!("PLUGIN_{plugin_id}:{key}");
                let _ = conn.execute(
                    "INSERT OR REPLACE INTO metric(sourceType, date, bucket, value, updatedAt, instanceId) \
                     VALUES (?, ?, ?, ?, CAST(strftime('%s','now') AS INTEGER) * 1000, ?)",
                    (
                        source.as_str(),
                        date,
                        spec.bucket.as_str(),
                        *value,
                        instance_id.as_str(),
                    ),
                );
                let _ = conn.execute(
                    "INSERT OR REPLACE INTO metric_meta(sourceType, pluginId, metricKey, displayName, unit, bucket, updatedAt) \
                     VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        source.as_str(),
                        plugin_id.as_str(),
                        key.as_str(),
                        spec.display_name.as_str(),
                        spec.unit.as_str(),
                        spec.bucket.as_str(),
                        now,
                    ),
                );
            }
            Ok(())
        });
        metrics
            .keys()
            .filter(|key| specs.iter().any(|spec| &spec.metric_key == *key))
            .count() as i64
    }

    fn record_health(&self, scope: &PluginScope, healthy: bool, message: &str) {
        let specs = self.metric_specs(&scope.plugin_id);
        let now = Self::now_millis();
        let plugin_id = scope.plugin_id.clone();
        let instance_id = scope.instance_id.clone();
        let message = message.to_string();
        let _ = self.registry.db().with_writer(|conn| {
            for spec in &specs {
                let source = format!("PLUGIN_{plugin_id}:{}", spec.metric_key);
                let _ = conn.execute(
                    "INSERT OR REPLACE INTO source_health(sourceType, healthy, lastSuccessAt, message, instanceId) \
                     VALUES (?, ?, ?, ?, ?)",
                    (
                        source.as_str(),
                        if healthy { 1 } else { 0 },
                        now,
                        message.as_str(),
                        instance_id.as_str(),
                    ),
                );
            }
            Ok(())
        });
    }
}

use std::collections::BTreeMap;

/// `fetch` 的结构化结果。
enum FetchResult {
    Success(BTreeMap<String, f64>),
    Empty,
    NotLoggedIn,
    Temporary(String),
    Failure(String),
}

impl FetchResult {
    fn parse(value: &Value) -> FetchResult {
        if let Some(items) = value.as_array() {
            return FetchResult::Success(collect_metrics(items));
        }
        let Some(object) = value.as_object() else {
            return FetchResult::Empty;
        };
        let status = object.get("status").and_then(Value::as_str).unwrap_or("");
        let message = object
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        match status {
            "empty" => FetchResult::Empty,
            "authRequired" => FetchResult::NotLoggedIn,
            "temporary" => FetchResult::Temporary(message),
            "failure" => FetchResult::Failure(message),
            "success" => FetchResult::Success(collect_metrics(
                object
                    .get("metrics")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]),
            )),
            _ => {
                if let Some(metrics) = object.get("metrics") {
                    let mut out = BTreeMap::new();
                    if let Some(map) = metrics.as_object() {
                        for (key, value) in map {
                            if let Some(number) = value.as_f64() {
                                out.insert(key.clone(), number);
                            }
                        }
                    }
                    FetchResult::Success(out)
                } else {
                    FetchResult::Empty
                }
            }
        }
    }
}

fn collect_metrics(items: &[Value]) -> BTreeMap<String, f64> {
    let mut out = BTreeMap::new();
    for item in items {
        let Some(object) = item.as_object() else { continue };
        let key = object
            .get("metricKey")
            .or_else(|| object.get("key"))
            .and_then(Value::as_str);
        let value = object
            .get("value")
            .and_then(Value::as_f64)
            .or_else(|| object.get("value").and_then(Value::as_str).and_then(|v| v.parse().ok()));
        if let (Some(key), Some(value)) = (key, value) {
            out.insert(key.to_string(), value);
        }
    }
    out
}
