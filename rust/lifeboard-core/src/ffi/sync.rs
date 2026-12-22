//! 同步编排的 FFI 边界（M3 Android）。
//!
//! 核心的 `services::sync` 只定义「怎么搬字节」，具体网络由宿主实现
//! [`HostSyncTransport`] 后注入：Android 用 OkHttp，桌面用 reqwest。
//! 合并、落地与设备列表条件写仍全部留在核心，两端共用同一套逻辑。
//!
//! ## 为什么回调走 JSON 信封
//!
//! 与 [`super::plugin`] 一致：FFI 侧只承认按值类型，若把
//! [`TransportError`] 的五个分支逐个镜像成 UniFFI 枚举，会多出一组
//! 只为绑定存在的类型。这里统一用 `{"ok":...}` 信封，Kotlin 侧照常
//! 把 HTTP 状态翻成语义化 `kind`，适配器再转回核心枚举。

use crate::services::sync::{
    backup_now, decode_snapshot, encode_snapshot, import_local, list_backups, restore_backup,
    run_sync, RemoteObject, SyncTransport, TransportError,
};
use crate::services::{backup as local_backup, AppServices};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// 宿主传输层回调。
///
/// 三个方法都返回 JSON 字符串：
/// - 成功：`{"ok":true,...}`
/// - 失败：`{"ok":false,"kind":"network|unauthorized|protocol|...","message":"..."}`
///
/// `get` 成功时还要带 `found`、`data`（标准 base64）与可选 `etag`；
/// `put` 成功时带可选 `etag`。
#[uniffi::export(with_foreign)]
pub trait HostSyncTransport: Send + Sync {
    /// 确保远端目录存在；对象存储实现可直接返回成功。
    fn ensure_dir(&self, url: String) -> String;

    /// 读取一个远端对象；不存在返回 `ok=true,found=false`。
    fn get(&self, url: String) -> String;

    /// 写入：`if_match` 为裸星号时发送 If-None-Match: *，其余值原样用作 If-Match。
    fn put(&self, url: String, body: Vec<u8>, if_match: Option<String>) -> String;
}

/// 把 FFI 传输契约接到核心 [`SyncTransport`]。
pub(crate) struct SyncTransportAdapter(pub Arc<dyn HostSyncTransport>);

impl SyncTransport for SyncTransportAdapter {
    fn ensure_dir(&self, url: &str) -> Result<(), TransportError> {
        parse_envelope(&self.0.ensure_dir(url.to_string())).map(|_| ())
    }

    fn get(&self, url: &str) -> Result<Option<RemoteObject>, TransportError> {
        let value = parse_envelope(&self.0.get(url.to_string()))?;
        if !value.get("found").and_then(Value::as_bool).unwrap_or(false) {
            return Ok(None);
        }
        let data = value
            .get("data")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let bytes = STANDARD
            .decode(data)
            .map_err(|error| TransportError::Protocol(format!("同步数据不是合法 base64：{error}")))?;
        let etag = value.get("etag").and_then(Value::as_str).map(str::to_string);
        Ok(Some(RemoteObject { bytes, etag }))
    }

    fn put(
        &self,
        url: &str,
        body: &[u8],
        if_match: Option<&str>,
    ) -> Result<Option<String>, TransportError> {
        let value = parse_envelope(&self.0.put(
            url.to_string(),
            body.to_vec(),
            if_match.map(str::to_string),
        ))?;
        Ok(value.get("etag").and_then(Value::as_str).map(str::to_string))
    }
}

/// 执行一次完整同步并返回 JSON 结果。
///
/// 成功：`{"ok":true,"merged":"<base64>","rows":n,"conflicts":n,"deleted":n,"devices":n}`；
/// 失败：`{"ok":false,"error":{"code":"SYNC_*","message":"..."}}`。
/// `merged` 由宿主持久化成本地下次的 base。
pub(crate) fn run_sync_ffi(
    services: &AppServices,
    transport: Arc<dyn HostSyncTransport>,
    root: String,
    device_id: String,
    base: Option<Vec<u8>>,
) -> String {
    // 本地基线只是三方比较的缓存。损坏时与桌面端一致，重新全量合并；
    // 远端快照仍由 run_sync 严格解码和校验，不能把远端损坏当成空数据。
    let base_snapshot = base.as_deref().and_then(|bytes| decode_snapshot(bytes).ok());

    let adapter = SyncTransportAdapter(transport);
    let settings = services.settings_arc();
    let outcome = match run_sync(
        &adapter,
        &root,
        services.db(),
        &device_id,
        settings.as_deref(),
        base_snapshot.as_ref(),
    ) {
        Ok(outcome) => outcome,
        Err(error) => return error_json(error.code(), &error.to_string()),
    };

    let merged = match encode_snapshot(&outcome.merged) {
        Ok(bytes) => bytes,
        Err(error) => return error_json(error.code(), &error.to_string()),
    };

    json!({
        "ok": true,
        "merged": STANDARD.encode(merged),
        "rows": outcome.applied.rows,
        "conflicts": outcome.stats.conflicts,
        "conflictItems": outcome.stats.conflict_items,
        "deleted": outcome.stats.deleted,
        "devices": outcome.devices,
    })
    .to_string()
}

/// 备份到远端，返回备份索引里全部条目的元信息。
///
/// 成功：`{"ok":true,"backups":[{"id","createdAt","schema","deviceId","source","size"}]}`。
pub(crate) fn backup_ffi(
    services: &AppServices,
    transport: Arc<dyn HostSyncTransport>,
    root: String,
    device_id: String,
    source: String,
) -> String {
    let adapter = SyncTransportAdapter(transport);
    let settings = services.settings_arc();
    match backup_now(
        &adapter,
        &root,
        services.db(),
        &device_id,
        settings.as_deref(),
        &source,
    ) {
        Ok(backups) => json!({ "ok": true, "backups": backups }).to_string(),
        Err(error) => error_json(error.code(), &error.to_string()),
    }
}

/// 列出远端备份（不修改任何数据）。
pub(crate) fn list_backups_ffi(
    transport: Arc<dyn HostSyncTransport>,
    root: String,
    device_id: String,
) -> String {
    let adapter = SyncTransportAdapter(transport);
    match list_backups(&adapter, &root, &device_id) {
        Ok(backups) => json!({ "ok": true, "backups": backups }).to_string(),
        Err(error) => error_json(error.code(), &error.to_string()),
    }
}

/// 从远端备份恢复。
///
/// 成功：`{"ok":true,"rows":n,"base":"<base64>"}`；`base` 用于更新本地同步基线。
pub(crate) fn restore_backup_ffi(
    services: &AppServices,
    transport: Arc<dyn HostSyncTransport>,
    root: String,
    device_id: String,
    backup_id: String,
) -> String {
    let adapter = SyncTransportAdapter(transport);
    let settings = services.settings_arc();
    let outcome = match restore_backup(
        &adapter,
        &root,
        services.db(),
        &device_id,
        settings.as_deref(),
        &backup_id,
    ) {
        Ok(outcome) => outcome,
        Err(error) => return error_json(error.code(), &error.to_string()),
    };
    let base = match encode_snapshot(&outcome.snapshot) {
        Ok(bytes) => bytes,
        Err(error) => return error_json(error.code(), &error.to_string()),
    };
    json!({
        "ok": true,
        "rows": outcome.applied.rows,
        "base": STANDARD.encode(base),
    })
    .to_string()
}

/// Android 侧数据根：DB 位于 `<appData>/databases/lifeboard.db`，插件包与备份在 `<appData>/files`。
fn android_data_root(services: &AppServices) -> PathBuf {
    let db = services.db();
    let Some(parent) = db.path().parent() else {
        return PathBuf::from(".");
    };
    if parent.file_name().and_then(|name| name.to_str()) == Some("databases") {
        parent
            .parent()
            .map(|root| root.join("files"))
            .unwrap_or_else(|| parent.to_path_buf())
    } else {
        parent.to_path_buf()
    }
}

/// 导出本地完整备份（`.lbbackup.zip`，base64）供宿主写入用户选择的文件。
pub(crate) fn export_local_ffi(services: &AppServices, device_id: String) -> String {
    let settings = services.settings_arc();
    let data_root = android_data_root(services);
    match local_backup::create_backup(
        services.db(),
        &data_root,
        &device_id,
        settings.as_deref(),
        "manual",
        None,
    ) {
        Ok(report) => match std::fs::read(&report.path) {
            Ok(bytes) => json!({
                "ok": true,
                "data": STANDARD.encode(bytes),
                "name": report.file_name,
                "schema": report.schema,
                "containsSecrets": report.contains_secrets,
                "blobs": report.blobs,
            })
            .to_string(),
            Err(error) => error_json("BACKUP_IO", &format!("读取备份文件失败：{error}")),
        },
        Err(message) => error_json("BACKUP_FAILED", &message),
    }
}

/// 用宿主读到的本地备份文件恢复：
/// - `.lbbackup.zip`：校验并暂存，宿主重启后由启动流程应用；
/// - 旧 `.json.gz` 快照：保持只读兼容，按原逻辑整体导入。
pub(crate) fn import_local_ffi(services: &AppServices, data: Vec<u8>) -> String {
    let settings = services.settings_arc();
    if data.starts_with(b"PK\x03\x04") {
        let data_root = android_data_root(services);
        let device_id = settings
            .as_deref()
            .map(|store| store.get("sync.device_id"))
            .unwrap_or_default();
        return match local_backup::stage_restore(
            services.db(),
            &data_root,
            &device_id,
            settings.as_deref(),
            &data,
        ) {
            Ok(report) => json!({
                "ok": true,
                "staged": report.staged,
                "restartRequired": report.restart_required,
                "backupName": report.backup_name,
                "schema": report.schema,
                "blobsRestored": report.blobs_restored,
                "containsSecrets": report.contains_secrets,
                "rows": 0,
            })
            .to_string(),
            Err(message) => error_json("BACKUP_RESTORE_FAILED", &message),
        };
    }
    let outcome = match import_local(services.db(), &data, settings.as_deref()) {
        Ok(outcome) => outcome,
        Err(error) => return error_json(error.code(), &error.to_string()),
    };
    let base = match encode_snapshot(&outcome.snapshot) {
        Ok(bytes) => bytes,
        Err(error) => return error_json(error.code(), &error.to_string()),
    };
    json!({
        "ok": true,
        "rows": outcome.applied.rows,
        "base": STANDARD.encode(base),
    })
    .to_string()
}

/// Phase 4：创建统一 `.lbbackup.zip` 本地备份，返回 base64 字节供宿主保存。
pub(crate) fn local_backup_zip_ffi(
    services: &AppServices,
    device_id: String,
    source: String,
    data_root: String,
) -> String {
    let settings = services.settings_arc();
    match local_backup::create_backup(
        services.db(),
        Path::new(&data_root),
        &device_id,
        settings.as_deref(),
        &source,
        None,
    ) {
        Ok(report) => match std::fs::read(&report.path) {
            Ok(bytes) => json!({
                "ok": true,
                "data": STANDARD.encode(bytes),
                "name": report.file_name,
                "schema": report.schema,
                "containsSecrets": report.contains_secrets,
                "blobs": report.blobs,
            })
            .to_string(),
            Err(error) => error_json("BACKUP_IO", &format!("读取备份文件失败：{error}")),
        },
        Err(message) => error_json("BACKUP_FAILED", &message),
    }
}

/// Phase 4：校验并暂存本地备份，返回 `restartRequired` 由宿主重启后应用。
pub(crate) fn local_restore_zip_ffi(
    services: &AppServices,
    device_id: String,
    data_root: String,
    data: Vec<u8>,
) -> String {
    let settings = services.settings_arc();
    match local_backup::stage_restore(
        services.db(),
        Path::new(&data_root),
        &device_id,
        settings.as_deref(),
        &data,
    ) {
        Ok(report) => json!({
            "ok": true,
            "staged": report.staged,
            "restartRequired": report.restart_required,
            "backupName": report.backup_name,
            "schema": report.schema,
            "blobsRestored": report.blobs_restored,
            "containsSecrets": report.contains_secrets,
        })
        .to_string(),
        Err(message) => error_json("BACKUP_RESTORE_FAILED", &message),
    }
}

/// Phase 4：每日自动备份（当天已有备份时跳过）。
pub(crate) fn maybe_daily_backup_ffi(
    services: &AppServices,
    device_id: String,
    data_root: String,
) -> String {
    let settings = services.settings_arc();
    match local_backup::maybe_create_daily_backup(
        services.db(),
        Path::new(&data_root),
        &device_id,
        settings.as_deref(),
    ) {
        Ok(Some(report)) => json!({
            "ok": true,
            "created": true,
            "name": report.file_name,
            "size": report.size,
        })
        .to_string(),
        Ok(None) => json!({ "ok": true, "created": false }).to_string(),
        Err(message) => error_json("BACKUP_FAILED", &message),
    }
}

/// Phase 4：数据库健康检查（完整 integrity_check + foreign_key_check + 空间统计）。
pub(crate) fn db_health_ffi(services: &AppServices) -> String {
    match local_backup::check_health(services.db()) {
        Ok(report) => json!({ "ok": true, "health": report }).to_string(),
        Err(message) => error_json("DB_HEALTH_FAILED", &message),
    }
}

/// Phase 4：执行 VACUUM 并启用增量回收。
pub(crate) fn db_vacuum_ffi(services: &AppServices) -> String {
    match local_backup::vacuum_db(services.db()) {
        Ok(report) => json!({ "ok": true, "vacuum": report }).to_string(),
        Err(message) => error_json("DB_VACUUM_FAILED", &message),
    }
}

/// 解析宿主回调的成功信封；失败时把 `kind` 转回核心的 [`TransportError`]。
fn parse_envelope(text: &str) -> Result<Value, TransportError> {
    let value: Value = serde_json::from_str(text)
        .map_err(|error| TransportError::Protocol(format!("传输回调返回非法 JSON：{error}")))?;
    if value.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        return Ok(value);
    }
    Err(transport_error(&value))
}

fn transport_error(value: &Value) -> TransportError {
    let kind = value
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("protocol");
    let message = value
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("传输层失败")
        .to_string();
    match kind {
        "not_found" => TransportError::NotFound,
        "precondition_failed" => TransportError::PreconditionFailed,
        "unauthorized" => TransportError::Unauthorized,
        "network" => TransportError::Network(message),
        _ => TransportError::Protocol(message),
    }
}

fn error_json(code: &str, message: &str) -> String {
    json!({ "ok": false, "error": { "code": code, "message": message } }).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;
    use serde_json::Value;
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// 内存传输：验证 JSON 信封与远端布局，不联网。
    #[derive(Default)]
    struct MemoryTransport(Mutex<HashMap<String, Vec<u8>>>);

    impl HostSyncTransport for MemoryTransport {
        fn ensure_dir(&self, _url: String) -> String {
            json!({ "ok": true }).to_string()
        }

        fn get(&self, url: String) -> String {
            let map = self.0.lock().unwrap();
            match map.get(&url) {
                Some(bytes) => json!({
                    "ok": true,
                    "found": true,
                    "data": STANDARD.encode(bytes),
                })
                .to_string(),
                None => json!({ "ok": true, "found": false }).to_string(),
            }
        }

        fn put(&self, url: String, body: Vec<u8>, _if_match: Option<String>) -> String {
            self.0.lock().unwrap().insert(url, body);
            json!({ "ok": true }).to_string()
        }
    }

    fn temp_path(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "lifeboard_ffi_sync_{tag}_{}_{}_{nanos}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ))
    }

    fn cleanup(path: &Path) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    fn services(path: &Path) -> AppServices {
        AppServices::new(Arc::new(Db::open(path).unwrap()))
    }

    #[test]
    fn 内存传输完成往返并上传设备文件() {
        let path = temp_path("roundtrip");
        let services = services(&path);
        let transport = Arc::new(MemoryTransport::default());
        let dyn_transport: Arc<dyn HostSyncTransport> = transport.clone();

        let response = run_sync_ffi(
            &services,
            dyn_transport,
            "https://dav.example.com/dav/LifeBoard".to_string(),
            "device-a".to_string(),
            None,
        );
        cleanup(&path);

        let value: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(value["ok"], true, "实际回包：{response}");
        assert_eq!(value["devices"], 1);
        assert!(value["merged"].as_str().is_some_and(|text| !text.is_empty()));

        // 每台设备写自己的文件，设备列表用条件写补上自己
        let map = transport.0.lock().unwrap();
        assert!(map.contains_key("https://dav.example.com/dav/LifeBoard/devices/device-a.json.gz"));
        assert!(map.contains_key("https://dav.example.com/dav/LifeBoard/devices.json"));
    }

    #[test]
    fn 本地基线损坏时仍能完成同步并重建基线() {
        let path = temp_path("corrupt-base");
        let services = services(&path);
        let response = run_sync_ffi(
            &services,
            Arc::new(MemoryTransport::default()),
            "fake://root".into(),
            "device-a".into(),
            Some(vec![0x1f, 0x8b, 0, 1]),
        );
        let value: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(value["ok"], true, "实际回包：{response}");
        let merged = STANDARD.decode(value["merged"].as_str().unwrap()).unwrap();
        assert!(decode_snapshot(&merged).is_ok());
        drop(services);
        cleanup(&path);
    }

    #[test]
    fn 传输失败映射成同步错误信封() {
        struct Denied;
        impl HostSyncTransport for Denied {
            fn ensure_dir(&self, _url: String) -> String {
                json!({ "ok": false, "kind": "unauthorized", "message": "认证失败" }).to_string()
            }
            fn get(&self, _url: String) -> String {
                json!({ "ok": false, "kind": "unauthorized", "message": "认证失败" }).to_string()
            }
            fn put(&self, _url: String, _body: Vec<u8>, _if_match: Option<String>) -> String {
                json!({ "ok": false, "kind": "unauthorized", "message": "认证失败" }).to_string()
            }
        }

        let path = temp_path("denied");
        let services = services(&path);
        let response = run_sync_ffi(
            &services,
            Arc::new(Denied),
            "https://dav.example.com/dav/LifeBoard".to_string(),
            "device-a".to_string(),
            None,
        );
        cleanup(&path);

        let value: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"]["code"], "SYNC_TRANSPORT_ERROR");
    }
}
