//! 桌面同步桥方法：`sync.config.get/set`、`sync.status`、`sync.test`、`sync.run`。
//!
//! 这些方法在壳层拦截（`CoreHost::call`），不进 core 的 Dispatcher：
//! 传输实现属于平台能力，core 只提供编排（`services::sync::run_sync`）。
//!
//! 支持两条通道：WebDAV（Basic 认证）与 Cloudflare Worker + R2（Bearer token），
//! 合并与落地逻辑完全共用。

use super::config;
use super::{CloudflareTransport, WebdavTransport};
use lifeboard_core::db::Db;
use lifeboard_core::platform::{SecretCodec, SettingsStore};
use lifeboard_core::services::sync::{
    backup_now, export_local, import_local, list_backups, restore_backup, run_sync, join_url,
    SyncTransport,
};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

pub struct SyncContext {
    pub db: Arc<Db>,
    pub settings: Arc<dyn SettingsStore>,
    pub secret: Arc<dyn SecretCodec>,
    pub dir: PathBuf,
}

impl SyncContext {
    pub fn dispatch(&self, method: &str, params: Option<&Value>) -> Value {
        match method {
            "sync.config.get" => ok(config::status_json(self.settings.as_ref())),
            "sync.config.set" => self.set_config(params),
            "sync.status" => ok(config::status_json(self.settings.as_ref())),
            "sync.test" => self.test(params),
            "sync.run" => self.run(),
            "sync.backup" => self.backup(),
            "sync.backups.list" => self.list_remote_backups(),
            "sync.restore" => self.restore(params),
            "sync.backup.local" => self.backup_local(),
            "sync.restore.local" => self.restore_local(),
            other => err("SYNC_METHOD_NOT_FOUND", &format!("未知同步方法：{other}")),
        }
    }

    fn set_config(&self, params: Option<&Value>) -> Value {
        let params = params.cloned().unwrap_or_else(|| json!({}));
        let previous = config::read_config(self.settings.as_ref());
        let channel = text(&params, "channel")
            .map(|value| config::normalize_channel(&value))
            .unwrap_or_else(|| previous.channel.clone());
        let url = text(&params, "url").unwrap_or(previous.url);
        let user = text(&params, "user").unwrap_or(previous.user);
        let cf_endpoint = text(&params, "cfEndpoint").unwrap_or(previous.cf_endpoint);
        let cf_space = text(&params, "cfSpace").unwrap_or(previous.cf_space);
        let auto = params
            .get("auto")
            .and_then(Value::as_bool)
            .unwrap_or(previous.auto);
        let interval_hours = params
            .get("intervalHours")
            .and_then(Value::as_i64)
            .unwrap_or(previous.interval_hours)
            .clamp(1, 168);

        config::write_config(
            self.settings.as_ref(),
            &config::SyncConfig {
                channel,
                url,
                user,
                cf_endpoint,
                cf_space,
                auto,
                interval_hours,
            },
        );
        if let Some(password) = text(&params, "password") {
            if let Err(message) = config::write_password(
                self.settings.as_ref(),
                self.secret.as_ref(),
                &password,
            ) {
                return err("SYNC_SECRET_ERROR", &message);
            }
        }
        if let Some(token) = text(&params, "cfToken") {
            if let Err(message) = config::write_token(
                self.settings.as_ref(),
                self.secret.as_ref(),
                &token,
            ) {
                return err("SYNC_SECRET_ERROR", &message);
            }
        }
        // 范围是本机设置：传逗号分隔标记，非法值统一收敛为已知子集
        if let Some(raw) = text(&params, "scopes") {
            let scopes = lifeboard_core::services::sync::SyncScopes::parse(&raw);
            self.settings.put(config::KEY_SCOPES, &scopes.to_setting());
        }
        ok(config::status_json(self.settings.as_ref()))
    }

    fn test(&self, params: Option<&Value>) -> Value {
        let params = params.cloned().unwrap_or_else(|| json!({}));
        let mut effective = config::read_config(self.settings.as_ref());
        if let Some(channel) = text(&params, "channel") {
            effective.channel = config::normalize_channel(&channel);
        }
        if let Some(value) = text(&params, "url") {
            effective.url = value;
        }
        if let Some(value) = text(&params, "user") {
            effective.user = value;
        }
        if let Some(value) = text(&params, "cfEndpoint") {
            effective.cf_endpoint = value;
        }
        if let Some(value) = text(&params, "cfSpace") {
            effective.cf_space = value;
        }

        let (password, token) = match self.credentials(Some(&params)) {
            Ok(pair) => pair,
            Err(message) => return err("SYNC_SECRET_ERROR", &message),
        };
        if let Err((code, message)) = validate_config(&effective, &token) {
            return err(code, &message);
        }

        let proxy = proxy_url(self.settings.as_ref());
        let (transport, root) = match build_transport(
            &effective,
            password,
            token,
            proxy.as_deref(),
        ) {
            Ok(pair) => pair,
            Err((code, message)) => return err(code, &message),
        };
        if let Err(error) = transport.ensure_dir(&root) {
            return err("SYNC_TRANSPORT_ERROR", &error.to_string());
        }
        let list_url = join_url(&root, "devices.json");
        match transport.get(&list_url) {
            Ok(_) => {
                let name = if effective.channel == config::CHANNEL_CLOUDFLARE {
                    "Cloudflare"
                } else {
                    "WebDAV"
                };
                ok(json!({ "message": format!("{name} 连接成功") }))
            }
            Err(error) => err("SYNC_TRANSPORT_ERROR", &error.to_string()),
        }
    }

    fn run(&self) -> Value {
        let stored = config::read_config(self.settings.as_ref());
        let (password, token) = match self.credentials(None) {
            Ok(pair) => pair,
            Err(message) => return err("SYNC_SECRET_ERROR", &message),
        };
        if let Err((code, message)) = validate_config(&stored, &token) {
            return err(code, &message);
        }
        let proxy = proxy_url(self.settings.as_ref());
        let (transport, root) = match build_transport(&stored, password, token, proxy.as_deref()) {
            Ok(pair) => pair,
            Err((code, message)) => return err(code, &message),
        };
        let device = config::device_id(self.settings.as_ref());
        let base = config::read_base(&self.dir);
        match run_sync(
            transport.as_ref(),
            &root,
            self.db.as_ref(),
            &device,
            Some(self.settings.as_ref()),
            base.as_ref(),
        ) {
            Ok(outcome) => {
                if let Err(message) = config::write_base(&self.dir, &outcome.merged) {
                    config::record_failure(self.settings.as_ref(), &message);
                    return err("SYNC_BASE_WRITE_FAILED", &message);
                }
                let mut stats = json!({
                    "rows": outcome.applied.rows,
                    "conflicts": outcome.stats.conflicts,
                    "conflictItems": outcome.stats.conflict_items,
                    "deleted": outcome.stats.deleted,
                    "devices": outcome.devices,
                    "at": config::now_millis(),
                });
                // 插件包单独一条内容寻址通道：清单随快照范围开关启停，
                // 失败不阻断数据同步，只把原因带回界面
                let scopes = lifeboard_core::services::sync::scopes::read(Some(
                    self.settings.as_ref(),
                ));
                if scopes.plugin_packages {
                    let plugins_root = crate::platform::files::plugins_root();
                    match super::packages::sync_packages(
                        transport.as_ref(),
                        &root,
                        &device,
                        &plugins_root,
                        Some(self.db.as_ref()),
                    ) {
                        Ok(pkg) => {
                            stats["packagesUploaded"] = json!(pkg.uploaded);
                            stats["packagesDownloaded"] = json!(pkg.downloaded);
                        }
                        Err(message) => {
                            crate::log_line(&format!("sync: 插件包同步失败 {message}"));
                            stats["packagesError"] = json!(message);
                        }
                    }
                }
                config::record_success(self.settings.as_ref(), &stats);
                ok(stats)
            }
            Err(error) => {
                config::record_failure(self.settings.as_ref(), &error.to_string());
                err(error.code(), &error.to_string())
            }
        }
    }

    /// 备份当前状态到远端（手动备份，最多保留 10 份）。
    fn backup(&self) -> Value {
        let (transport, root) = match self.transport_and_root() {
            Ok(pair) => pair,
            Err((code, message)) => return err(code, &message),
        };
        let device = config::device_id(self.settings.as_ref());
        match backup_now(
            transport.as_ref(),
            &root,
            self.db.as_ref(),
            &device,
            Some(self.settings.as_ref()),
            "manual",
        ) {
            Ok(backups) => ok(json!({ "backups": backups })),
            Err(error) => err(error.code(), &error.to_string()),
        }
    }

    /// 列出远端已有的备份。
    fn list_remote_backups(&self) -> Value {
        let (transport, root) = match self.transport_and_root() {
            Ok(pair) => pair,
            Err((code, message)) => return err(code, &message),
        };
        let device = config::device_id(self.settings.as_ref());
        match list_backups(transport.as_ref(), &root, &device) {
            Ok(backups) => ok(json!({ "backups": backups })),
            Err(error) => err(error.code(), &error.to_string()),
        }
    }

    /// 从远端备份恢复；恢复前核心会自动追加一条安全备份。
    fn restore(&self, params: Option<&Value>) -> Value {
        let id = params
            .and_then(|value| text(value, "id"))
            .unwrap_or_default();
        if id.trim().is_empty() {
            return err("SYNC_BACKUP_ID_REQUIRED", "请选择要恢复的备份");
        }
        let (transport, root) = match self.transport_and_root() {
            Ok(pair) => pair,
            Err((code, message)) => return err(code, &message),
        };
        let device = config::device_id(self.settings.as_ref());
        match restore_backup(
            transport.as_ref(),
            &root,
            self.db.as_ref(),
            &device,
            Some(self.settings.as_ref()),
            &id,
        ) {
            Ok(outcome) => {
                if let Err(message) = config::write_base(&self.dir, &outcome.snapshot) {
                    return err("SYNC_BASE_WRITE_FAILED", &message);
                }
                ok(json!({ "rows": outcome.applied.rows }))
            }
            Err(error) => err(error.code(), &error.to_string()),
        }
    }

    /// 本地备份：统一 `.lbbackup.zip`（SQLite 在线备份 + manifest + 引用包），弹保存对话框。
    fn backup_local(&self) -> Value {
        let device = config::device_id(self.settings.as_ref());
        let data_root = self
            .db
            .path()
            .parent()
            .map(|path| path.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("."));
        let report = match lifeboard_core::services::backup::create_backup(
            self.db.as_ref(),
            &data_root,
            &device,
            Some(self.settings.as_ref()),
            "manual",
            None,
        ) {
            Ok(report) => report,
            Err(message) => return err("BACKUP_FAILED", &message),
        };
        let Some(path) = rfd::FileDialog::new()
            .add_filter("LifeBoard 备份（.lbbackup.zip）", &["zip"])
            .set_file_name(&report.file_name)
            .set_title("备份到本地")
            .save_file()
        else {
            return ok(json!({ "cancelled": true }));
        };
        match std::fs::copy(&report.path, &path) {
            Ok(size) => ok(json!({
                "path": path.to_string_lossy(),
                "size": size,
                "cancelled": false,
                "format": "lbbackup.zip",
            })),
            Err(error) => err("SYNC_IO_ERROR", &format!("写入备份文件失败：{error}")),
        }
    }

    /// 本地恢复：`.lbbackup.zip` 校验暂存并在重启时替换；旧 `.json.gz` 快照保持兼容。
    fn restore_local(&self) -> Value {
        let Some(path) = rfd::FileDialog::new()
            .add_filter("LifeBoard 备份", &["zip", "gz"])
            .set_title("选择 LifeBoard 备份文件")
            .pick_file()
        else {
            return ok(json!({ "cancelled": true }));
        };
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) => return err("SYNC_IO_ERROR", &format!("读取备份文件失败：{error}")),
        };
        let device = config::device_id(self.settings.as_ref());
        let data_root = self
            .db
            .path()
            .parent()
            .map(|path| path.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("."));

        if bytes.starts_with(b"PK\x03\x04") {
            return match lifeboard_core::services::backup::stage_restore(
                self.db.as_ref(),
                &data_root,
                &device,
                Some(self.settings.as_ref()),
                &bytes,
            ) {
                Ok(report) => ok(json!({
                    "cancelled": false,
                    "staged": report.staged,
                    "restartRequired": report.restart_required,
                    "backupName": report.backup_name,
                    "schema": report.schema,
                    "blobsRestored": report.blobs_restored,
                    "containsSecrets": report.contains_secrets,
                })),
                Err(message) => err("BACKUP_RESTORE_FAILED", &message),
            };
        }

        // 旧 .json.gz 快照：先把当前状态写到本地安全备份，再整体导入
        let current = match export_local(self.db.as_ref(), &device, Some(self.settings.as_ref())) {
            Ok(current) => current,
            Err(error) => return err(error.code(), &format!("无法创建恢复前备份：{error}")),
        };
        if let Err(error) = std::fs::create_dir_all(&self.dir)
            .and_then(|_| std::fs::write(self.dir.join("before-restore.json.gz"), current))
        {
            return err("SYNC_IO_ERROR", &format!("无法保存恢复前备份：{error}"));
        }

        match import_local(self.db.as_ref(), &bytes, Some(self.settings.as_ref())) {
            Ok(outcome) => {
                if let Err(message) = config::write_base(&self.dir, &outcome.snapshot) {
                    return err("SYNC_BASE_WRITE_FAILED", &message);
                }
                ok(json!({ "rows": outcome.applied.rows, "cancelled": false }))
            }
            Err(error) => err(error.code(), &error.to_string()),
        }
    }

    /// 读取并校验配置，构建传输与远端根地址。
    fn transport_and_root(&self) -> Result<(Box<dyn SyncTransport>, String), (&'static str, String)> {
        let stored = config::read_config(self.settings.as_ref());
        let (password, token) = self
            .credentials(None)
            .map_err(|message| ("SYNC_SECRET_ERROR", message))?;
        validate_config(&stored, &token)?;
        let proxy = proxy_url(self.settings.as_ref());
        build_transport(&stored, password, token, proxy.as_deref())
    }

    /// 读密码与令牌；参数里给了非空值优先用参数（测试连接时可选覆盖）。
    fn credentials(&self, params: Option<&Value>) -> Result<(String, String), String> {
        let password = match params.and_then(|value| text(value, "password")) {
            Some(value) if !value.is_empty() => value,
            _ => config::read_password(self.settings.as_ref(), self.secret.as_ref())?,
        };
        let token = match params.and_then(|value| text(value, "cfToken")) {
            Some(value) if !value.is_empty() => value,
            _ => config::read_token(self.settings.as_ref(), self.secret.as_ref())?,
        };
        Ok((password, token))
    }
}

fn validate_config(
    config: &config::SyncConfig,
    token: &str,
) -> Result<(), (&'static str, String)> {
    if config.channel == config::CHANNEL_CLOUDFLARE {
        if config.cf_endpoint.trim().is_empty() {
            return Err((
                "SYNC_NOT_CONFIGURED",
                "请先填写 Cloudflare Worker 地址".to_string(),
            ));
        }
        if config.cf_space.trim().is_empty() {
            return Err(("SYNC_NOT_CONFIGURED", "请先填写同步空间名".to_string()));
        }
        if token.is_empty() {
            return Err((
                "SYNC_NOT_CONFIGURED",
                "请先填写 Cloudflare 同步令牌".to_string(),
            ));
        }
    } else if config.url.trim().is_empty() {
        return Err(("SYNC_NOT_CONFIGURED", "请先填写 WebDAV 地址".to_string()));
    }
    Ok(())
}

/// 按通道构建传输与远端根地址。
fn build_transport(
    config: &config::SyncConfig,
    password: String,
    token: String,
    proxy: Option<&str>,
) -> Result<(Box<dyn SyncTransport>, String), (&'static str, String)> {
    if config.channel == config::CHANNEL_CLOUDFLARE {
        let transport = CloudflareTransport::new(token, proxy)
            .map_err(|error| ("SYNC_TRANSPORT_ERROR", error.to_string()))?;
        Ok((Box::new(transport), config::cloudflare_root(config)))
    } else {
        let transport = WebdavTransport::new(config.user.clone(), password, proxy)
            .map_err(|error| ("SYNC_TRANSPORT_ERROR", error.to_string()))?;
        Ok((Box::new(transport), config::webdav_root(&config.url)))
    }
}

fn proxy_url(settings: &dyn SettingsStore) -> Option<String> {
    if settings.get("proxy_mode") == "manual" {
        let url = settings.get("proxy_url");
        if url.trim().is_empty() {
            None
        } else {
            Some(url)
        }
    } else {
        None
    }
}

fn text(params: &Value, key: &str) -> Option<String> {
    params.get(key).and_then(Value::as_str).map(str::to_string)
}

fn ok(result: Value) -> Value {
    json!({ "ok": true, "result": result })
}

fn err(code: &str, message: &str) -> Value {
    json!({ "ok": false, "error": { "code": code, "message": message } })
}
