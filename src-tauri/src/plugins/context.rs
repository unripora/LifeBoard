//! 插件 `ctx.*` 的桌面后端（实现核心 `CtxBackend`）。
//!
//! 凭据走 DPAPI 加密后落 `plugin_credential`；文件落在插件私有目录；
//! 指标、原始记录与查询痕迹直接写库。所有越权路径都由 `plugin_id` 固定，
//! 插件无法读写别的插件数据。

use base64::Engine as _;
use chrono::{Duration as ChronoDuration, Local};
use lifeboard_core::db::Db;
use lifeboard_core::platform::plugin::{PluginInvoker, PluginScope};
use lifeboard_core::platform::SecretCodec;
use lifeboard_core::plugins::ctx::{
    CtxBackend, DeliveryLevel, NotifyRequest, RawRecord,
};
use lifeboard_core::plugins::metric::MetricSample;
use lifeboard_core::services::backfill as backfill_service;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// 某个插件实例的上下文后端。
///
/// 作用域同时决定三件事：凭据/原始记录/查询痕迹落在哪一行、
/// 指标写入带哪个 `instanceId`、文件落在哪个私有目录。
/// `ctx.pluginId()` 仍返回 manifest id，插件源码无感知。
pub struct HostContext {
    db: Arc<Db>,
    secret: Arc<dyn SecretCodec>,
    scope: PluginScope,
    collect_date: Arc<Mutex<String>>,
    root: PathBuf,
    ws: Arc<crate::plugins::ws::WsHub>,
    sessions: Arc<crate::plugins::session::SessionHub>,
    /// `ctx.backfill` 用的插件调用器；未装配时该方法返回明确错误
    invoker: Option<Arc<dyn PluginInvoker>>,
}

impl HostContext {
    pub fn new(
        db: Arc<Db>,
        secret: Arc<dyn SecretCodec>,
        scope: PluginScope,
        collect_date: Arc<Mutex<String>>,
        ws: Arc<crate::plugins::ws::WsHub>,
        sessions: Arc<crate::plugins::session::SessionHub>,
        invoker: Option<Arc<dyn PluginInvoker>>,
    ) -> Self {
        let root = crate::platform::files::plugin_instance_dir(&scope.plugin_id, &scope.instance_id)
            .unwrap_or_else(|_| crate::platform::files::lifeboard_dir().join("plugins"));
        Self {
            db,
            secret,
            scope,
            collect_date,
            root,
            ws,
            sessions,
            invoker,
        }
    }

    fn plugin_id(&self) -> &str {
        &self.scope.plugin_id
    }

    fn instance_id(&self) -> &str {
        &self.scope.instance_id
    }

    fn source_key(&self, metric_key: &str) -> String {
        format!("PLUGIN_{}:{}", self.plugin_id(), metric_key)
    }

    fn now_millis() -> i64 {
        chrono::Utc::now().timestamp_millis()
    }

    fn effective_date(&self, date: &str) -> String {
        if !date.trim().is_empty() {
            return date.to_string();
        }
        let bound = self
            .collect_date
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        if !bound.trim().is_empty() {
            bound
        } else {
            Local::now().date_naive().to_string()
        }
    }
}

impl CtxBackend for HostContext {
    fn credentials_get(&self, slot: &str) -> Result<Option<String>, String> {
        let plugin_id = self.plugin_id().to_string();
        let instance_id = self.instance_id().to_string();
        let cipher = self.db.with_writer(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT cipherText FROM plugin_credential \
                     WHERE pluginId = ? AND instanceId = ? AND slot = ?",
                )
                .map_err(|error| error.to_string())?;
            let mut rows = stmt
                .query((plugin_id.as_str(), instance_id.as_str(), slot))
                .map_err(|error| error.to_string())?;
            match rows.next().map_err(|error| error.to_string())? {
                Some(row) => Ok(Some(row.get::<_, String>(0).map_err(|e| e.to_string())?)),
                None => Ok(None),
            }
        })?;
        let Some(cipher) = cipher else {
            return Ok(None);
        };
        let sealed = base64::engine::general_purpose::STANDARD
            .decode(cipher)
            .map_err(|_| "凭据密文不是合法 base64".to_string())?;
        // 解不开（换账户/重装）按「没有凭据」处理，让用户重新登录
        match self.secret.open(&sealed) {
            Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            Err(_) => Ok(None),
        }
    }

    fn credentials_set(&self, slot: &str, value: Option<&str>) -> Result<(), String> {
        let plugin_id = self.plugin_id().to_string();
        let instance_id = self.instance_id().to_string();
        let Some(value) = value else {
            self.db.with_writer(|conn| {
                conn.execute(
                    "DELETE FROM plugin_credential \
                     WHERE pluginId = ? AND instanceId = ? AND slot = ?",
                    (plugin_id.as_str(), instance_id.as_str(), slot),
                )
                .map_err(|error| error.to_string())?;
                Ok(())
            })?;
            return Ok(());
        };
        let sealed = self.secret.seal(value.as_bytes())?;
        let cipher = base64::engine::general_purpose::STANDARD.encode(sealed);
        let now = Self::now_millis();
        self.db.with_writer(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO plugin_credential(pluginId, instanceId, slot, cipherText, updatedAt) \
                 VALUES (?, ?, ?, ?, ?)",
                (
                    plugin_id.as_str(),
                    instance_id.as_str(),
                    slot,
                    cipher.as_str(),
                    now,
                ),
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
    }

    fn credentials_clear(&self) -> Result<(), String> {
        let plugin_id = self.plugin_id().to_string();
        let instance_id = self.instance_id().to_string();
        self.db.with_writer(|conn| {
            conn.execute(
                "DELETE FROM plugin_credential WHERE pluginId = ? AND instanceId = ?",
                (plugin_id.as_str(), instance_id.as_str()),
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
    }

    fn files_root(&self) -> Option<PathBuf> {
        let _ = std::fs::create_dir_all(&self.root);
        Some(self.root.clone())
    }

    fn recent_metrics(&self, key: &str, days: u32) -> Result<Vec<MetricSample>, String> {
        if days == 0 {
            return Ok(Vec::new());
        }
        let source = self.source_key(key);
        let instance = self.instance_id().to_string();
        let today = Local::now().date_naive();
        let from = (today - ChronoDuration::days(days as i64 - 1)).to_string();
        let to = today.to_string();
        self.db.with_writer(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT date, value FROM metric \
                     WHERE sourceType = ? AND instanceId = ? AND date BETWEEN ? AND ? \
                     ORDER BY date ASC",
                )
                .map_err(|error| error.to_string())?;
            let rows = stmt
                .query_map(
                    (
                        source.as_str(),
                        instance.as_str(),
                        from.as_str(),
                        to.as_str(),
                    ),
                    |row| {
                        Ok(MetricSample {
                            date: row.get(0)?,
                            value: row.get(1)?,
                        })
                    },
                )
                .map_err(|error| error.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())
        })
    }

    fn report_raw_records(
        &self,
        key: &str,
        records: &[RawRecord],
        date: &str,
    ) -> Result<(), String> {
        if key.trim().is_empty() || records.is_empty() {
            return Ok(());
        }
        let plugin_id = self.plugin_id().to_string();
        let instance_id = self.instance_id().to_string();
        let metric_key = key.to_string();
        let date = self.effective_date(date);
        self.db.with_writer(|conn| {
            conn.execute(
                "DELETE FROM plugin_raw_record \
                 WHERE pluginId = ? AND instanceId = ? AND date = ? AND metricKey = ?",
                (
                    plugin_id.as_str(),
                    instance_id.as_str(),
                    date.as_str(),
                    metric_key.as_str(),
                ),
            )
            .map_err(|error| error.to_string())?;
            for (index, record) in records.iter().enumerate() {
                conn.execute(
                    "INSERT INTO plugin_raw_record(pluginId, date, metricKey, instanceId, timestamp, value, detail, seq) \
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        plugin_id.as_str(),
                        date.as_str(),
                        metric_key.as_str(),
                        instance_id.as_str(),
                        record.timestamp,
                        record.value,
                        record.detail.clone().unwrap_or_default(),
                        index as i64,
                    ),
                )
                .map_err(|error| error.to_string())?;
            }
            conn.execute(
                "INSERT OR REPLACE INTO plugin_metric_query(pluginId, instanceId, date, metricKey) \
                 VALUES (?, ?, ?, ?)",
                (
                    plugin_id.as_str(),
                    instance_id.as_str(),
                    date.as_str(),
                    metric_key.as_str(),
                ),
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
    }

    fn report_metric_queried(&self, key: &str, date: &str) -> Result<(), String> {
        if key.trim().is_empty() {
            return Ok(());
        }
        let plugin_id = self.plugin_id().to_string();
        let instance_id = self.instance_id().to_string();
        let metric_key = key.to_string();
        let date = self.effective_date(date);
        self.db.with_writer(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO plugin_metric_query(pluginId, instanceId, date, metricKey) \
                 VALUES (?, ?, ?, ?)",
                (
                    plugin_id.as_str(),
                    instance_id.as_str(),
                    date.as_str(),
                    metric_key.as_str(),
                ),
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
    }

    fn report(&self, key: &str, value: f64, at: &str) -> Result<(), String> {
        if key.trim().is_empty() || value == 0.0 {
            return Ok(());
        }
        let source = self.source_key(key);
        let bucket = self.db.with_writer(|conn| {
            let mut stmt = conn
                .prepare("SELECT bucket FROM metric_meta WHERE sourceType = ?")
                .map_err(|error| error.to_string())?;
            let mut rows = stmt
                .query([source.as_str()])
                .map_err(|error| error.to_string())?;
            match rows.next().map_err(|error| error.to_string())? {
                Some(row) => Ok(Some(row.get::<_, String>(0).map_err(|e| e.to_string())?)),
                None => Ok(None),
            }
        })?;
        // 未声明的指标没有量纲，丢弃并记日志（与 Kotlin 一致）
        let Some(bucket) = bucket else {
            eprintln!(
                "[plugin] {} 上报了未声明的指标 {key}，已丢弃",
                self.plugin_id()
            );
            return Ok(());
        };
        let date = if at.trim().is_empty() {
            Local::now().date_naive().to_string()
        } else {
            at.to_string()
        };
        let instance_id = self.instance_id().to_string();
        self.db.with_writer(|conn| {
            conn.execute(
                "INSERT OR IGNORE INTO metric(sourceType, date, bucket, value, updatedAt, instanceId) \
                 VALUES (?, ?, ?, 0, CAST(strftime('%s','now') AS INTEGER) * 1000, ?)",
                (
                    source.as_str(),
                    date.as_str(),
                    bucket.as_str(),
                    instance_id.as_str(),
                ),
            )
            .map_err(|error| error.to_string())?;
            conn.execute(
                "UPDATE metric \
                 SET value = value + ?, updatedAt = CAST(strftime('%s','now') AS INTEGER) * 1000 \
                 WHERE sourceType = ? AND instanceId = ? AND date = ? AND bucket = ?",
                (
                    value,
                    source.as_str(),
                    instance_id.as_str(),
                    date.as_str(),
                    bucket.as_str(),
                ),
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
    }

    fn notify(&self, request: &NotifyRequest) -> Result<DeliveryLevel, String> {
        let mut notification = notify_rust::Notification::new();
        notification.summary(&request.title);
        if let Some(body) = &request.body {
            notification.body(body);
        }
        match notification.show() {
            Ok(_) => Ok(DeliveryLevel::Weak),
            Err(error) => Err(format!("发送通知失败：{error}")),
        }
    }

    fn log(&self, level: &str, plugin_id: &str, message: &str) {
        // 发行版是 GUI 子系统，stderr 看不到任何东西：warn/error 必须落壳日志，
        // 否则「采集失败一大堆」时无从查起。debug/info 仍走 stderr，
        // 避免逐条 HTTP 日志把壳日志淹没。
        if level == "w" || level == "e" {
            crate::log_line(&format!("[plugin:{level}] [{plugin_id}] {message}"));
        } else {
            eprintln!("[plugin:{}:{level}] {message}", self.plugin_id());
        }
    }

    fn emit_stream(&self, text: &str) {
        // 阶段 C 差异：事件推送尚未接线到 Tauri 事件总线，先落日志保证不丢
        eprintln!("[plugin:{}:stream] {text}", self.plugin_id());
    }

    fn emit_session(&self, payload: &str) {
        // 会话事件交给会话中心折成快照；`plugin.detail` 再从快照求值绑定。
        // 作用域带上实例，两个账号的会话不会互相覆盖。
        self.sessions.emit(&self.scope, payload);
    }

    fn collect_date(&self) -> String {
        self.collect_date
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    fn backfill(&self, days: u32) -> Result<i64, String> {
        let invoker = self
            .invoker
            .clone()
            .ok_or_else(|| "插件调用能力未装配，无法回补".to_string())?;
        backfill_service::start(invoker, &self.scope, days)
    }

    fn ws_call(
        &self,
        name: &str,
        args: &[serde_json::Value],
    ) -> Result<String, String> {
        self.ws.ws_call(name, args)
    }

    fn live_call(
        &self,
        name: &str,
        args: &[serde_json::Value],
    ) -> Result<String, String> {
        self.ws.live_call(name, args)
    }
}
