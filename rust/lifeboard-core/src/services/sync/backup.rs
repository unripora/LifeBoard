//! 手动备份与恢复：把完整快照滚动归档到远端单个文件。
//!
//! ## 为什么是单文件滚动集合
//!
//! [`SyncTransport`] 只有 `ensure_dir` / `get` / `put`，没有「列举目录」与「删除」。
//! 若按时间生成多个文件，保留策略既不知道有哪些旧文件，也删不掉。
//! 因此一个设备只写一个文件，里面是一个数组，新备份在前，超过上限丢弃最旧的。
//!
//! 文件路径：`{root}/backups/manual-{deviceId}.json`。
//! 每条记录的 `data` 是独立 gzip 快照的 base64，恢复时按 `id` 取出即可。

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};

use super::{
    apply_settings, decode_snapshot, encode_snapshot, export_snapshot, join_url, replace_snapshot,
    ApplyStats, SyncError, SyncSnapshot, SyncTransport,
};
use crate::db::Db;
use crate::platform::SettingsStore;

/// 每个设备保留的备份份数。
pub const MAX_BACKUPS: usize = 10;

/// 归档索引版本。v2 起快照带 `instanceId`；读取侧不校验该字段，
/// 旧索引仍能解析，写入时统一升级为新版本。
const ARCHIVE_VERSION: i64 = 2;

/// 远端备份索引。字段名与前端 DTO 对齐（camelCase）。
#[derive(Debug, Clone, Serialize, Deserialize)]
struct BackupArchive {
    #[serde(default = "archive_version")]
    version: i64,
    #[serde(default)]
    entries: Vec<BackupEntry>,
}

impl Default for BackupArchive {
    fn default() -> Self {
        Self {
            version: ARCHIVE_VERSION,
            entries: Vec::new(),
        }
    }
}

fn archive_version() -> i64 {
    ARCHIVE_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BackupEntry {
    id: String,
    #[serde(rename = "createdAt")]
    created_at: i64,
    schema: i64,
    #[serde(rename = "deviceId")]
    device_id: String,
    /// `manual`（用户主动备份）或 `auto`（恢复前的安全快照）。
    source: String,
    /// 压缩字节数，供界面展示，避免每次都解码 base64。
    size: usize,
    /// gzip 快照的 base64。
    data: String,
}

/// 返回给界面的备份元信息（不含快照本体）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupInfo {
    pub id: String,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
    pub schema: i64,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    pub source: String,
    pub size: usize,
}

/// 恢复结果：落地统计 + 被恢复的快照（宿主用它更新本地同步基线）。
#[derive(Debug)]
pub struct RestoreOutcome {
    pub applied: ApplyStats,
    pub snapshot: SyncSnapshot,
}

/// 备份到远端，返回备份完成后索引里的全部条目（新备份在最前）。
pub fn backup_now(
    transport: &dyn SyncTransport,
    root: &str,
    db: &Db,
    device_id: &str,
    settings: Option<&dyn SettingsStore>,
    source: &str,
) -> Result<Vec<BackupInfo>, SyncError> {
    let snapshot = export_snapshot(db, device_id, settings)?;
    let bytes = encode_snapshot(&snapshot)?;
    let mut archive = read_archive(transport, root, device_id)?;
    push_entry(&mut archive, &bytes, &snapshot, source);
    write_archive(transport, root, device_id, &archive)?;
    Ok(archive.entries.iter().map(info_of).collect())
}

/// 列出远端已有的备份（新备份在最前）。
pub fn list_backups(
    transport: &dyn SyncTransport,
    root: &str,
    device_id: &str,
) -> Result<Vec<BackupInfo>, SyncError> {
    let archive = read_archive(transport, root, device_id)?;
    Ok(archive.entries.iter().map(info_of).collect())
}

/// 从远端备份恢复。
///
/// 恢复前先把当前状态作为一条 `auto` 备份写回同一索引，成功后才替换本地数据。
pub fn restore_backup(
    transport: &dyn SyncTransport,
    root: &str,
    db: &Db,
    device_id: &str,
    settings: Option<&dyn SettingsStore>,
    backup_id: &str,
) -> Result<RestoreOutcome, SyncError> {
    let mut archive = read_archive(transport, root, device_id)?;
    let entry = archive
        .entries
        .iter()
        .find(|entry| entry.id == backup_id)
        .ok_or(SyncError::BackupNotFound)?;
    let raw = STANDARD
        .decode(&entry.data)
        .map_err(|error| SyncError::Codec(format!("备份数据损坏：{error}")))?;
    let mut snapshot = decode_snapshot(&raw)?;
    super::scopes::strip(&mut snapshot, super::scopes::read(settings));

    super::snapshot::validate_snapshot(&snapshot)?;
    let current = export_snapshot(db, device_id, settings)?;
    let current_bytes = encode_snapshot(&current)?;
    push_entry(&mut archive, &current_bytes, &current, "auto");
    write_archive(transport, root, device_id, &archive)?;

    let applied = replace_snapshot(db, &snapshot, super::scopes::read(settings))?;
    if let Some(store) = settings {
        apply_settings(store, &snapshot.settings);
    }
    Ok(RestoreOutcome { applied, snapshot })
}

/// 导出本地快照为 gzip 字节（本地备份用，不联网）。
pub fn export_local(
    db: &Db,
    device_id: &str,
    settings: Option<&dyn SettingsStore>,
) -> Result<Vec<u8>, SyncError> {
    let snapshot = export_snapshot(db, device_id, settings)?;
    encode_snapshot(&snapshot)
}

/// 用本地备份文件恢复（整体替换，不联网）。
pub fn import_local(
    db: &Db,
    bytes: &[u8],
    settings: Option<&dyn SettingsStore>,
) -> Result<RestoreOutcome, SyncError> {
    let mut snapshot = decode_snapshot(bytes)?;
    super::scopes::strip(&mut snapshot, super::scopes::read(settings));
    let applied = replace_snapshot(db, &snapshot, super::scopes::read(settings))?;
    if let Some(store) = settings {
        apply_settings(store, &snapshot.settings);
    }
    Ok(RestoreOutcome { applied, snapshot })
}

/// 备份索引的远端地址。
pub fn archive_url(root: &str, device_id: &str) -> String {
    join_url(root, &format!("backups/manual-{device_id}.json"))
}

fn read_archive(
    transport: &dyn SyncTransport,
    root: &str,
    device_id: &str,
) -> Result<BackupArchive, SyncError> {
    let url = archive_url(root, device_id);
    match transport.get(&url).map_err(SyncError::from)? {
        Some(object) => serde_json::from_slice(&object.bytes)
            .map_err(|error| SyncError::Codec(format!("备份索引损坏：{error}"))),
        None => Ok(BackupArchive::default()),
    }
}

fn write_archive(
    transport: &dyn SyncTransport,
    root: &str,
    device_id: &str,
    archive: &BackupArchive,
) -> Result<(), SyncError> {
    transport.ensure_dir(root).map_err(SyncError::from)?;
    transport
        .ensure_dir(&join_url(root, "backups"))
        .map_err(SyncError::from)?;
    let body = serde_json::to_vec(archive)?;
    transport
        .put(&archive_url(root, device_id), &body, None)
        .map_err(SyncError::from)?;
    Ok(())
}

fn push_entry(
    archive: &mut BackupArchive,
    bytes: &[u8],
    snapshot: &SyncSnapshot,
    source: &str,
) {
    let created_at = chrono::Utc::now().timestamp_millis();
    archive.entries.insert(
        0,
        BackupEntry {
            id: new_backup_id(created_at),
            created_at,
            schema: snapshot.schema,
            device_id: snapshot.device_id.clone(),
            source: source.to_string(),
            size: bytes.len(),
            data: STANDARD.encode(bytes),
        },
    );
    archive.entries.truncate(MAX_BACKUPS);
}

fn info_of(entry: &BackupEntry) -> BackupInfo {
    BackupInfo {
        id: entry.id.clone(),
        created_at: entry.created_at,
        schema: entry.schema,
        device_id: entry.device_id.clone(),
        source: entry.source.clone(),
        size: entry.size,
    }
}

fn new_backup_id(created_at: i64) -> String {
    use rand::RngCore;
    let mut tail = [0u8; 3];
    rand::thread_rng().fill_bytes(&mut tail);
    let suffix: String = tail.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{created_at}-{suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[derive(Default)]
    struct MemoryTransport(Mutex<HashMap<String, Vec<u8>>>);

    impl SyncTransport for MemoryTransport {
        fn ensure_dir(&self, _url: &str) -> Result<(), super::super::TransportError> {
            Ok(())
        }

        fn get(
            &self,
            url: &str,
        ) -> Result<Option<super::super::RemoteObject>, super::super::TransportError> {
            Ok(self.0.lock().unwrap().get(url).map(|bytes| super::super::RemoteObject {
                bytes: bytes.clone(),
                etag: None,
            }))
        }

        fn put(
            &self,
            url: &str,
            body: &[u8],
            _if_match: Option<&str>,
        ) -> Result<Option<String>, super::super::TransportError> {
            self.0.lock().unwrap().insert(url.to_string(), body.to_vec());
            Ok(None)
        }
    }

    fn temp_db(tag: &str) -> (PathBuf, Db) {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "lifeboard_backup_{tag}_{}_{}_{nanos}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        (path.clone(), Db::open(&path).unwrap())
    }

    fn cleanup(path: &Path) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    fn insert_task(db: &Db, title: &str) {
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO task(title,sourceType,metricBucket,threshold,weight,remindLevel,\
                 windowStartMinute,windowEndMinute,enabled,windows,startDate,endDate,repeatType,\
                 weekdayMask,anchorDay,anchorMonth,ruleId,timeSource,doneRemindLevel,\
                 doneToastEnabled,windowOffsetMinutes,updatedAt) \
                 VALUES(?,'MANUAL','FLAG',1,1,0,0,1440,1,'0-1440','','','DAILY','',1,1,0,\
                 'FOLLOW_RULE',0,0,0,1000)",
                [title],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
    }

    fn count_tasks(db: &Db) -> i64 {
        db.with_writer(|conn| {
            conn.query_row("SELECT count(*) FROM task", [], |row| row.get(0))
                .map_err(|error| error.to_string())
        })
        .unwrap()
    }

    #[test]
    fn 备份列表新备份在前且可恢复() {
        let (path, db) = temp_db("roundtrip");
        insert_task(&db, "原始任务");
        let transport = MemoryTransport::default();
        let root = "fake://root";

        let first = backup_now(&transport, root, &db, "dev-a", None, "manual").unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].source, "manual");

        insert_task(&db, "后来的任务");
        assert_eq!(count_tasks(&db), 2);

        let list = list_backups(&transport, root, "dev-a").unwrap();
        assert_eq!(list.len(), 1);
        let restored = restore_backup(&transport, root, &db, "dev-a", None, &list[0].id).unwrap();
        assert!(restored.applied.rows >= 1);
        assert_eq!(count_tasks(&db), 1, "恢复后应回到备份时的状态");

        // 恢复前自动追加了一条 auto 备份
        let after = list_backups(&transport, root, "dev-a").unwrap();
        assert_eq!(after.len(), 2);
        assert_eq!(after[0].source, "auto");
        cleanup(&path);
    }

    #[test]
    fn 安全备份被拒时保留当前任务() {
        struct ReadOnly(MemoryTransport);
        impl SyncTransport for ReadOnly {
            fn ensure_dir(&self, url: &str) -> Result<(), super::super::TransportError> {
                self.0.ensure_dir(url)
            }
            fn get(&self, url: &str) -> Result<Option<super::super::RemoteObject>, super::super::TransportError> {
                self.0.get(url)
            }
            fn put(&self, _: &str, _: &[u8], _: Option<&str>) -> Result<Option<String>, super::super::TransportError> {
                Err(super::super::TransportError::Unauthorized)
            }
        }

        let (path, db) = temp_db("failed-safety");
        insert_task(&db, "备份时任务");
        let transport = MemoryTransport::default();
        let backups = backup_now(&transport, "fake://root", &db, "dev-a", None, "manual").unwrap();
        insert_task(&db, "必须保留的任务");

        let result = restore_backup(&ReadOnly(transport), "fake://root", &db, "dev-a", None, &backups[0].id);
        assert_eq!(result.unwrap_err().code(), "SYNC_TRANSPORT_ERROR");
        assert_eq!(count_tasks(&db), 2);
        drop(db);
        cleanup(&path);
    }

    #[test]
    fn 备份超过上限时丢弃最旧的() {
        let (path, db) = temp_db("cap");
        insert_task(&db, "任务");
        let transport = MemoryTransport::default();
        let root = "fake://root";
        for _ in 0..(MAX_BACKUPS + 3) {
            backup_now(&transport, root, &db, "dev-a", None, "manual").unwrap();
        }
        let list = list_backups(&transport, root, "dev-a").unwrap();
        assert_eq!(list.len(), MAX_BACKUPS);
        cleanup(&path);
    }

    #[test]
    fn 恢复不存在的备份返回明确错误() {
        let (path, db) = temp_db("missing");
        let transport = MemoryTransport::default();
        let error = restore_backup(&transport, "fake://root", &db, "dev-a", None, "nope").unwrap_err();
        assert_eq!(error.code(), "SYNC_BACKUP_NOT_FOUND");
        cleanup(&path);
    }

    #[test]
    fn 本地导出导入整体替换() {
        let (path, db) = temp_db("local");
        insert_task(&db, "原始任务");
        let bytes = export_local(&db, "dev-a", None).unwrap();

        insert_task(&db, "后来的任务");
        assert_eq!(count_tasks(&db), 2);

        let outcome = import_local(&db, &bytes, None).unwrap();
        assert!(outcome.applied.rows >= 1);
        assert_eq!(count_tasks(&db), 1, "本地恢复应整体替换为备份内容");
        cleanup(&path);
    }
}
