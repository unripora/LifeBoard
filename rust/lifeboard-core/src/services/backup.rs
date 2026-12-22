//! 统一本地备份（`.lbbackup.zip`）、恢复暂存与数据库健康检查（Phase 4）。
//!
//! 备份包结构：
//! - `manifest.json`：格式版本、schema、创建时间、设备、来源、敏感表清单、
//!   引用的内容寻址 blob 列表；
//! - `lifeboard.db`：`VACUUM INTO` 生成的在线一致性快照（单文件、无 WAL）；
//! - `packages/<blobHash>.jsplugin`：`plugin_package_version` 引用到的包。
//!
//! 恢复采用「校验 → 自动备份当前 → 写 staging → 落 marker → 重启时替换」：
//! 替换发生在所有 DB 连接关闭后的下一次启动，失败保留回滚副本，
//! 满足 Windows 文件占用与后台服务并发写入约束。

use crate::db::{Db, SCHEMA_VERSION};
use crate::platform::SettingsStore;
use rusqlite::{params_from_iter, Connection};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub const BACKUP_SUFFIX: &str = ".lbbackup.zip";
pub const FORMAT_VERSION: i64 = 1;
pub const AUTO_BACKUP_KEEP: usize = 7;
pub const SENSITIVE_TABLES: &[&str] = &["plugin_credential", "app_setting"];
const SENSITIVE_SETTING_KEYS: &[&str] = &["sync.webdav.password", "sync.cf.token"];
const JS_SUFFIX: &str = ".jsplugin";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlobEntry {
    pub hash: String,
    pub size: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupManifest {
    pub format: i64,
    pub schema: i64,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
    #[serde(rename = "appVersion", default)]
    pub app_version: String,
    #[serde(rename = "deviceId", default)]
    pub device_id: String,
    pub source: String,
    #[serde(rename = "containsSecrets")]
    pub contains_secrets: bool,
    #[serde(rename = "sensitiveTables", default)]
    pub sensitive_tables: Vec<String>,
    #[serde(default)]
    pub blobs: Vec<BlobEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BackupReport {
    #[serde(rename = "fileName")]
    pub file_name: String,
    pub path: String,
    pub size: u64,
    pub schema: i64,
    pub blobs: usize,
    #[serde(rename = "containsSecrets")]
    pub contains_secrets: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalBackupInfo {
    #[serde(rename = "fileName")]
    pub file_name: String,
    pub path: String,
    pub size: u64,
    #[serde(rename = "modifiedAt")]
    pub modified_at: i64,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RestoreStageReport {
    pub staged: bool,
    #[serde(rename = "restartRequired")]
    pub restart_required: bool,
    #[serde(rename = "backupName")]
    pub backup_name: String,
    pub schema: i64,
    #[serde(rename = "blobsRestored")]
    pub blobs_restored: usize,
    #[serde(rename = "containsSecrets")]
    pub contains_secrets: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct AppliedRestore {
    pub schema: i64,
    #[serde(rename = "previousBackup")]
    pub previous_backup: String,
    #[serde(rename = "blobCount")]
    pub blob_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingRestore {
    #[serde(rename = "stagedDb")]
    staged_db: String,
    #[serde(rename = "targetDb")]
    target_db: String,
    #[serde(rename = "previousBackup")]
    previous_backup: String,
    manifest: BackupManifest,
    #[serde(rename = "createdAt")]
    created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DbHealthReport {
    pub ok: bool,
    pub integrity: String,
    #[serde(rename = "foreignKeyIssues")]
    pub foreign_key_issues: usize,
    pub schema: i64,
    #[serde(rename = "pageCount")]
    pub page_count: i64,
    #[serde(rename = "freelistCount")]
    pub freelist_count: i64,
    #[serde(rename = "pageSize")]
    pub page_size: i64,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: i64,
    #[serde(rename = "freelistRatio")]
    pub freelist_ratio: f64,
    #[serde(rename = "autoVacuum")]
    pub auto_vacuum: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct VacuumReport {
    #[serde(rename = "beforeBytes")]
    pub before_bytes: i64,
    #[serde(rename = "afterBytes")]
    pub after_bytes: i64,
    #[serde(rename = "beforeFreelist")]
    pub before_freelist: i64,
    #[serde(rename = "afterFreelist")]
    pub after_freelist: i64,
    #[serde(rename = "autoVacuum")]
    pub auto_vacuum: i64,
}

fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn packages_dir(data_root: &Path) -> PathBuf {
    data_root.join("plugin-store").join("packages")
}

pub fn backups_dir(data_root: &Path) -> PathBuf {
    data_root.join("backups")
}

fn sanitize_source(source: &str) -> String {
    let cleaned: String = source
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
        .collect();
    if cleaned.is_empty() {
        "manual".to_string()
    } else {
        cleaned
    }
}

/// 列出本地备份（最新在前）。
pub fn list_local_backups(data_root: &Path) -> Vec<LocalBackupInfo> {
    let dir = backups_dir(data_root);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut list: Vec<LocalBackupInfo> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?.to_string();
            if !name.ends_with(BACKUP_SUFFIX) {
                return None;
            }
            let meta = entry.metadata().ok()?;
            let modified_at = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0);
            let source = name
                .split_once('-')
                .map(|(prefix, _)| prefix.to_string())
                .unwrap_or_else(|| "manual".to_string());
            Some(LocalBackupInfo {
                file_name: name,
                path: path.to_string_lossy().to_string(),
                size: meta.len(),
                modified_at,
                source,
            })
        })
        .collect();
    list.sort_by(|left, right| right.file_name.cmp(&left.file_name));
    list
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [name],
        |row| row.get::<_, i64>(0),
    )
    .map(|count| count > 0)
    .unwrap_or(false)
}

fn schema_of(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap_or(SCHEMA_VERSION)
}

fn referenced_blobs_conn(conn: &Connection) -> Result<Vec<String>, String> {
    if !table_exists(conn, "plugin_package_version") {
        return Ok(Vec::new());
    }
    let mut statement = conn
        .prepare("SELECT DISTINCT `blobHash` FROM plugin_package_version ORDER BY `blobHash`")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    Ok(rows)
}

fn detect_secrets_conn(conn: &Connection) -> Result<bool, String> {
    if table_exists(conn, "plugin_credential") {
        let credentials: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM plugin_credential WHERE `secret` = 1",
                [],
                |row| row.get(0),
            )
            .unwrap_or(0);
        if credentials > 0 {
            return Ok(true);
        }
    }
    if !table_exists(conn, "app_setting") {
        return Ok(false);
    }
    let placeholders = SENSITIVE_SETTING_KEYS
        .iter()
        .map(|_| "?")
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT COUNT(*) FROM app_setting WHERE `key` IN ({placeholders}) AND `value` <> ''"
    );
    let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
    let count: i64 = statement
        .query_row(params_from_iter(SENSITIVE_SETTING_KEYS.iter()), |row| row.get(0))
        .map_err(|error| error.to_string())?;
    Ok(count > 0)
}

fn vacuum_into_conn(conn: &Connection, target: &Path) -> Result<(), String> {
    if target.is_file() {
        let _ = std::fs::remove_file(target);
    }
    let escaped = target.to_string_lossy().replace('\'', "''");
    conn.execute_batch(&format!("VACUUM INTO '{escaped}'"))
        .map_err(|error| format!("SQLite 在线备份失败：{error}"))
}

/// 创建一份 `.lbbackup.zip` 本地备份并执行自动备份保留策略。
pub fn create_backup(
    db: &Db,
    data_root: &Path,
    device_id: &str,
    settings: Option<&dyn SettingsStore>,
    source: &str,
    dir: Option<&Path>,
) -> Result<BackupReport, String> {
    db.with_writer(|conn| {
        create_backup_conn(conn, data_root, device_id, settings, source, dir)
    })
}

pub(crate) fn create_backup_conn(
    conn: &Connection,
    data_root: &Path,
    device_id: &str,
    _settings: Option<&dyn SettingsStore>,
    source: &str,
    dir: Option<&Path>,
) -> Result<BackupReport, String> {
    let target_dir = match dir {
        Some(dir) => dir.to_path_buf(),
        None => backups_dir(data_root),
    };
    std::fs::create_dir_all(&target_dir)
        .map_err(|error| format!("创建备份目录失败：{error}"))?;
    let source = sanitize_source(source);
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let file_name = format!("{source}-{stamp}{BACKUP_SUFFIX}");
    let final_path = target_dir.join(&file_name);

    // 1) SQLite 在线一致性快照（同时压缩空闲页）
    let staging_db = target_dir.join(format!(
        ".backup-{}-{}.db.tmp",
        std::process::id(),
        now_millis()
    ));
    vacuum_into_conn(conn, &staging_db)?;

    let build = (|| -> Result<(Vec<BlobEntry>, bool, i64), String> {
        let blobs = referenced_blobs_conn(conn)?;
        let contains_secrets = detect_secrets_conn(conn)?;
        let packages = packages_dir(data_root);
        let mut entries = Vec::new();
        for hash in &blobs {
            let path = packages.join(format!("{hash}{JS_SUFFIX}"));
            if let Ok(meta) = std::fs::metadata(&path) {
                if meta.is_file() {
                    entries.push(BlobEntry {
                        hash: hash.clone(),
                        size: meta.len() as i64,
                    });
                }
            }
        }
        let schema = schema_of(conn);
        let manifest = BackupManifest {
            format: FORMAT_VERSION,
            schema,
            created_at: now_millis(),
            app_version: option_env!("CARGO_PKG_VERSION").unwrap_or("").to_string(),
            device_id: device_id.to_string(),
            source: source.clone(),
            contains_secrets,
            sensitive_tables: SENSITIVE_TABLES.iter().map(|item| item.to_string()).collect(),
            blobs: entries.clone(),
        };
        let manifest_bytes = serde_json::to_vec_pretty(&manifest)
            .map_err(|error| format!("序列化备份清单失败：{error}"))?;

        let temp_zip = target_dir.join(format!(
            ".backup-{}-{}.zip.tmp",
            std::process::id(),
            now_millis()
        ));
        let result = (|| -> Result<(), String> {
            let file = std::fs::File::create(&temp_zip)
                .map_err(|error| format!("创建备份包失败：{error}"))?;
            let mut writer = ZipWriter::new(file);
            let deflated =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            let stored =
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            writer
                .start_file("manifest.json", deflated)
                .map_err(|error| format!("写入备份清单失败：{error}"))?;
            writer
                .write_all(&manifest_bytes)
                .map_err(|error| format!("写入备份清单失败：{error}"))?;
            writer
                .start_file("lifeboard.db", stored)
                .map_err(|error| format!("写入备份数据库失败：{error}"))?;
            let mut db_file = std::fs::File::open(&staging_db)
                .map_err(|error| format!("读取在线备份数据库失败：{error}"))?;
            std::io::copy(&mut db_file, &mut writer)
                .map_err(|error| format!("写入备份数据库失败：{error}"))?;
            for blob in &entries {
                let path = packages.join(format!("{}{JS_SUFFIX}", blob.hash));
                let Ok(mut source_file) = std::fs::File::open(&path) else {
                    continue;
                };
                writer
                    .start_file(format!("packages/{}{JS_SUFFIX}", blob.hash), stored)
                    .map_err(|error| format!("写入插件包 {} 失败：{error}", blob.hash))?;
                std::io::copy(&mut source_file, &mut writer)
                    .map_err(|error| format!("写入插件包 {} 失败：{error}", blob.hash))?;
            }
            writer
                .finish()
                .map_err(|error| format!("完成备份包失败：{error}"))?;
            Ok(())
        })();
        if let Err(error) = result {
            let _ = std::fs::remove_file(&temp_zip);
            return Err(error);
        }
        if final_path.is_file() {
            let _ = std::fs::remove_file(&final_path);
        }
        std::fs::rename(&temp_zip, &final_path)
            .map_err(|error| format!("保存备份包失败：{error}"))?;
        Ok((entries, contains_secrets, schema))
    })();
    let _ = std::fs::remove_file(&staging_db);
    let (entries, contains_secrets, schema) = build?;
    for suffix in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", staging_db.display()));
    }

    // 2) 自动备份按天保留最近 N 份；升级/迁移前备份额外保留最新 5 份；手动保留 10 份
    prune_backups(&target_dir, "auto-", AUTO_BACKUP_KEEP);
    prune_backups(&target_dir, "pre-", 5);
    prune_backups(&target_dir, "manual-", 10);

    let size = std::fs::metadata(&final_path).map(|meta| meta.len()).unwrap_or(0);
    Ok(BackupReport {
        file_name,
        path: final_path.to_string_lossy().to_string(),
        size,
        schema,
        blobs: entries.len(),
        contains_secrets,
    })
}

/// 迁移前用当前连接生成统一 `.lbbackup.zip`（旧 schema 缺包表时只备数据库）。
pub fn backup_before_migration(
    conn: &Connection,
    db_path: &Path,
    from_version: i64,
) -> Result<BackupReport, String> {
    let data_root = db_path.parent().unwrap_or_else(|| Path::new("."));
    let source = format!("pre-migration-v{from_version}");
    create_backup_conn(conn, data_root, "local", None, &source, None)
}

/// 每天最多自动备份一次；已有当天备份返回 None。
pub fn maybe_create_daily_backup(
    db: &Db,
    data_root: &Path,
    device_id: &str,
    settings: Option<&dyn SettingsStore>,
) -> Result<Option<BackupReport>, String> {
    let dir = backups_dir(data_root);
    let today = format!("auto-{}", chrono::Local::now().format("%Y%m%d"));
    if let Ok(entries) = std::fs::read_dir(&dir) {
        let exists = entries.flatten().any(|entry| {
            entry
                .file_name()
                .to_str()
                .map(|name| name.starts_with(&today) && name.ends_with(BACKUP_SUFFIX))
                .unwrap_or(false)
        });
        if exists {
            return Ok(None);
        }
    }
    create_backup(db, data_root, device_id, settings, "auto", Some(&dir)).map(Some)
}

/// 校验备份 ZIP：manifest、数据库完整性、外键与 schema 兼容性。
pub fn validate_backup_zip(bytes: &[u8]) -> Result<(BackupManifest, Vec<u8>), String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|error| format!("备份文件不是合法 ZIP：{error}"))?;
    let manifest: BackupManifest = {
        let mut entry = archive
            .by_name("manifest.json")
            .map_err(|_| "备份缺少 manifest.json".to_string())?;
        let mut text = String::new();
        entry
            .read_to_string(&mut text)
            .map_err(|error| format!("读取备份清单失败：{error}"))?;
        serde_json::from_str(&text).map_err(|error| format!("备份清单解析失败：{error}"))?
    };
    if manifest.format > FORMAT_VERSION {
        return Err(format!(
            "备份格式版本 {} 高于当前支持的 {}",
            manifest.format, FORMAT_VERSION
        ));
    }
    if manifest.schema > SCHEMA_VERSION {
        return Err(format!(
            "备份数据库版本 {} 高于当前支持的 {}，请升级应用后再恢复",
            manifest.schema, SCHEMA_VERSION
        ));
    }
    let db_bytes = {
        let mut entry = archive
            .by_name("lifeboard.db")
            .map_err(|_| "备份缺少 lifeboard.db".to_string())?;
        let mut buffer = Vec::new();
        entry
            .read_to_end(&mut buffer)
            .map_err(|error| format!("读取备份数据库失败：{error}"))?;
        buffer
    };
    if db_bytes.is_empty() {
        return Err("备份数据库为空".to_string());
    }
    let temp = std::env::temp_dir().join(format!(
        "lifeboard-restore-check-{}-{}.db",
        std::process::id(),
        now_millis()
    ));
    let check = (|| -> Result<(), String> {
        std::fs::write(&temp, &db_bytes)
            .map_err(|error| format!("写入临时校验数据库失败：{error}"))?;
        let conn = Connection::open(&temp)
            .map_err(|error| format!("打开备份数据库失败：{error}"))?;
        let integrity: String = conn
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .map_err(|error| format!("执行完整性校验失败：{error}"))?;
        if !integrity.eq_ignore_ascii_case("ok") {
            return Err(format!("备份数据库完整性校验失败：{integrity}"));
        }
        let mut statement = conn
            .prepare("PRAGMA foreign_key_check")
            .map_err(|error| format!("执行外键校验失败：{error}"))?;
        let fk_rows = statement
            .query_map([], |_| Ok(()))
            .map_err(|error| format!("执行外键校验失败：{error}"))?
            .count();
        if fk_rows > 0 {
            return Err(format!("备份数据库外键校验失败：{fk_rows} 条异常"));
        }
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|error| format!("读取备份数据库版本失败：{error}"))?;
        if version > SCHEMA_VERSION {
            return Err(format!(
                "备份数据库版本 {version} 高于当前支持的 {SCHEMA_VERSION}"
            ));
        }
        Ok(())
    })();
    let _ = std::fs::remove_file(&temp);
    check?;
    Ok((manifest, db_bytes))
}

/// 校验并暂存恢复：自动备份当前 → 写 staging → 落 pending marker。
///
/// 真正替换数据库发生在下一次启动、所有 DB 连接关闭后的
/// [`apply_pending_restore`]；任何校验/写入失败都不会动当前数据库。
pub fn stage_restore(
    db: &Db,
    data_root: &Path,
    device_id: &str,
    settings: Option<&dyn SettingsStore>,
    zip_bytes: &[u8],
) -> Result<RestoreStageReport, String> {
    let (manifest, db_bytes) = validate_backup_zip(zip_bytes)?;
    // 恢复前保留当前现场（完整 .lbbackup.zip）
    let backup = create_backup(db, data_root, device_id, settings, "pre-restore", None)?;

    let target_db = db.path().to_path_buf();
    let staging_parent = target_db
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| data_root.to_path_buf());
    let staging_dir = staging_parent.join("restore-staging");
    if staging_dir.is_dir() {
        std::fs::remove_dir_all(&staging_dir)
            .map_err(|error| format!("清理上次恢复暂存失败：{error}"))?;
    }
    std::fs::create_dir_all(&staging_dir)
        .map_err(|error| format!("创建恢复暂存目录失败：{error}"))?;
    let staged_db = staging_dir.join("lifeboard.db");
    std::fs::write(&staged_db, &db_bytes)
        .map_err(|error| format!("写入恢复暂存数据库失败：{error}"))?;

    // 先恢复内容寻址包（幂等；未切换 DB 前对当前数据无影响）
    let packages = packages_dir(data_root);
    std::fs::create_dir_all(&packages).map_err(|error| format!("创建插件包目录失败：{error}"))?;
    let mut blobs_restored = 0usize;
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes))
        .map_err(|error| format!("备份文件不是合法 ZIP：{error}"))?;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("读取备份条目失败：{error}"))?;
        let name = entry.name().to_string();
        let Some(rest) = name.strip_prefix("packages/") else {
            continue;
        };
        let Some(hash) = rest.strip_suffix(JS_SUFFIX) else {
            continue;
        };
        if hash.len() != 64 || !hash.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) {
            continue;
        }
        let target = packages.join(format!("{hash}{JS_SUFFIX}"));
        if target.is_file() {
            continue;
        }
        let temp = packages.join(format!("{hash}{JS_SUFFIX}.restore"));
        let result = (|| -> Result<(), String> {
            let mut out = std::fs::File::create(&temp)
                .map_err(|error| format!("写入恢复插件包失败：{error}"))?;
            std::io::copy(&mut entry, &mut out)
                .map_err(|error| format!("写入恢复插件包失败：{error}"))?;
            out.sync_all()
                .map_err(|error| format!("同步恢复插件包失败：{error}"))?;
            drop(out);
            std::fs::rename(&temp, &target).map_err(|error| format!("落盘恢复插件包失败：{error}"))
        })();
        if let Err(error) = result {
            let _ = std::fs::remove_file(&temp);
            return Err(error);
        }
        blobs_restored += 1;
    }

    let pending = PendingRestore {
        staged_db: staged_db.to_string_lossy().to_string(),
        target_db: target_db.to_string_lossy().to_string(),
        previous_backup: backup.path,
        manifest: manifest.clone(),
        created_at: now_millis(),
    };
    let marker = data_root.join("restore-pending.json");
    let temp_marker = data_root.join("restore-pending.json.tmp");
    let marker_bytes = serde_json::to_vec_pretty(&pending)
        .map_err(|error| format!("序列化恢复标记失败：{error}"))?;
    std::fs::write(&temp_marker, &marker_bytes)
        .map_err(|error| format!("写入恢复标记失败：{error}"))?;
    std::fs::rename(&temp_marker, &marker)
        .map_err(|error| format!("提交恢复标记失败：{error}"))?;

    Ok(RestoreStageReport {
        staged: true,
        restart_required: true,
        backup_name: backup.file_name,
        schema: manifest.schema,
        blobs_restored,
        contains_secrets: manifest.contains_secrets,
    })
}

/// 在数据库打开前应用暂存的恢复；无标记返回 `Ok(None)`。
pub fn apply_pending_restore(data_root: &Path) -> Result<Option<AppliedRestore>, String> {
    let marker = data_root.join("restore-pending.json");
    if !marker.is_file() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(&marker)
        .map_err(|error| format!("读取恢复标记失败：{error}"))?;
    let pending: PendingRestore =
        serde_json::from_str(&text).map_err(|error| format!("恢复标记解析失败：{error}"))?;
    let staged = PathBuf::from(&pending.staged_db);
    if !staged.is_file() {
        return Err("恢复暂存的数据库文件缺失，已保留当前数据".to_string());
    }
    let target = PathBuf::from(&pending.target_db);
    let rollback = target.with_extension("db.restore-rollback");
    let _ = std::fs::remove_file(&rollback);
    if target.is_file() {
        std::fs::copy(&target, &rollback)
            .map_err(|error| format!("保存恢复回滚副本失败：{error}"))?;
    }
    // 旧库的 WAL/SHM 不能带到新库上
    for suffix in ["-wal", "-shm"] {
        let side = PathBuf::from(format!("{}{suffix}", target.display()));
        if side.is_file() {
            let _ = std::fs::remove_file(&side);
        }
    }
    let replace = || -> Result<(), String> {
        if target.exists() {
            std::fs::remove_file(&target)
                .map_err(|error| format!("替换数据库前移除旧文件失败：{error}"))?;
        }
        if std::fs::rename(&staged, &target).is_err() {
            std::fs::copy(&staged, &target)
                .map_err(|error| format!("写入恢复数据库失败：{error}"))?;
            let _ = std::fs::remove_file(&staged);
        }
        Ok(())
    };
    if let Err(error) = replace() {
        if rollback.is_file() {
            let _ = std::fs::remove_file(&target);
            let _ = std::fs::copy(&rollback, &target);
        }
        return Err(format!("{error}（已尝试回滚现场）"));
    }
    let _ = std::fs::remove_file(&rollback);
    let _ = std::fs::remove_file(&marker);
    if let Some(parent) = staged.parent() {
        let _ = std::fs::remove_dir_all(parent);
    }
    if let Some(parent) = target.parent() {
        for suffix in ["-wal", "-shm"] {
            let side = PathBuf::from(format!("{}{suffix}", target.display()));
            if side.is_file() {
                let _ = std::fs::remove_file(&side);
            }
        }
        let _ = parent;
    }
    Ok(Some(AppliedRestore {
        schema: pending.manifest.schema,
        previous_backup: pending.previous_backup,
        blob_count: pending.manifest.blobs.len(),
    }))
}

/// 健康检查：完整性、外键与空间统计（启动不默认执行）。
pub fn check_health(db: &Db) -> Result<DbHealthReport, String> {
    db.with_writer(|conn| {
        let integrity: String = conn
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .map_err(|error| format!("执行完整性校验失败：{error}"))?;
        let mut fk_statement = conn
            .prepare("PRAGMA foreign_key_check")
            .map_err(|error| format!("执行外键校验失败：{error}"))?;
        let foreign_key_issues = fk_statement
            .query_map([], |_| Ok(()))
            .map_err(|error| format!("执行外键校验失败：{error}"))?
            .count();
        let schema: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap_or(0);
        let page_count: i64 = conn
            .query_row("PRAGMA page_count", [], |row| row.get(0))
            .unwrap_or(0);
        let freelist_count: i64 = conn
            .query_row("PRAGMA freelist_count", [], |row| row.get(0))
            .unwrap_or(0);
        let page_size: i64 = conn
            .query_row("PRAGMA page_size", [], |row| row.get(0))
            .unwrap_or(0);
        let auto_vacuum: i64 = conn
            .query_row("PRAGMA auto_vacuum", [], |row| row.get(0))
            .unwrap_or(0);
        Ok(DbHealthReport {
            ok: integrity.eq_ignore_ascii_case("ok") && foreign_key_issues == 0,
            integrity,
            foreign_key_issues,
            schema,
            page_count,
            freelist_count,
            page_size,
            size_bytes: page_count.saturating_mul(page_size),
            freelist_ratio: if page_count > 0 {
                freelist_count as f64 / page_count as f64
            } else {
                0.0
            },
            auto_vacuum,
        })
    })
}

/// 执行一次 VACUUM，并把 `auto_vacuum` 设为 `INCREMENTAL`（后续可增量回收）。
pub fn vacuum_db(db: &Db) -> Result<VacuumReport, String> {
    let before = check_health(db)?;
    db.with_writer(|conn| {
        let auto_vacuum: i64 = conn
            .query_row("PRAGMA auto_vacuum", [], |row| row.get(0))
            .unwrap_or(0);
        if auto_vacuum != 2 {
            conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL")
                .map_err(|error| format!("设置增量回收模式失败：{error}"))?;
        }
        conn.execute_batch("VACUUM")
            .map_err(|error| format!("执行 VACUUM 失败：{error}"))?;
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
        Ok(())
    })?;
    let after = check_health(db)?;
    Ok(VacuumReport {
        before_bytes: before.size_bytes,
        after_bytes: after.size_bytes,
        before_freelist: before.freelist_count,
        after_freelist: after.freelist_count,
        auto_vacuum: after.auto_vacuum,
    })
}

/// 增量回收空闲页（未启用 incremental 时为空操作）。
pub fn incremental_vacuum(db: &Db, pages: i64) -> Result<(), String> {
    let pages = pages.max(0);
    db.with_writer(|conn| {
        conn.execute_batch(&format!("PRAGMA incremental_vacuum({pages})"))
            .map_err(|error| format!("增量回收失败：{error}"))
    })
}

fn prune_backups(dir: &Path, prefix: &str, keep: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(prefix) && name.ends_with(BACKUP_SUFFIX) {
                Some((name, entry.path()))
            } else {
                None
            }
        })
        .collect();
    // 文件名按时间戳命名：倒序即最新在前
    files.sort_by(|left, right| right.0.cmp(&left.0));
    if prefix == "auto-" {
        let mut seen_days = BTreeSet::new();
        let mut kept = 0usize;
        for (name, path) in files {
            let day: String = name
                .trim_start_matches("auto-")
                .chars()
                .take(8)
                .collect();
            if !seen_days.insert(day) {
                let _ = std::fs::remove_file(&path);
                continue;
            }
            if kept < keep {
                kept += 1;
            } else {
                let _ = std::fs::remove_file(&path);
            }
        }
    } else {
        for (_, path) in files.into_iter().skip(keep) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::plugin_package::{
        self, PluginPackageRow, PluginPackageVersionRow, TRUST_TRUSTED,
    };
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "lifeboard_backup_{tag}_{}_{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn seed_plugin(db: &Db, root: &Path) -> String {
        let blob = "a".repeat(64);
        let packages = root.join("plugin-store").join("packages");
        std::fs::create_dir_all(&packages).unwrap();
        let bytes = b"fake-plugin-package";
        std::fs::write(packages.join(format!("{blob}.jsplugin")), bytes).unwrap();
        plugin_package::upsert_version(
            db,
            &PluginPackageVersionRow {
                plugin_id: "demo".to_string(),
                blob_hash: blob.clone(),
                content_hash: "ABCDEF".to_string(),
                manifest_digest: "012345".to_string(),
                version_name: "1.0.0".to_string(),
                version_code: 1,
                manifest_json: "{}".to_string(),
                logo_data_uri: String::new(),
                manifest_parser_version: 1,
                size_bytes: bytes.len() as i64,
                installed_at: 1,
                trusted_at: Some(1),
                revoked_at: None,
            },
        )
        .unwrap();
        plugin_package::upsert_package(
            db,
            &PluginPackageRow {
                plugin_id: "demo".to_string(),
                active_hash: Some(blob.clone()),
                pending_hash: None,
                enabled: true,
                trust_state: TRUST_TRUSTED.to_string(),
                highest_version_code: 1,
                installed_at: 1,
                trusted_at: Some(1),
                updated_at: 1,
            },
        )
        .unwrap();
        blob
    }

    #[test]
    fn 统一备份校验暂存恢复与回滚标记() {
        let root = temp_root("restore");
        let db = Db::open(root.join("lifeboard.db")).unwrap();
        let blob = seed_plugin(&db, &root);

        let report = create_backup(&db, &root, "dev-a", None, "manual", None).unwrap();
        assert!(Path::new(&report.path).is_file());
        assert_eq!(report.blobs, 1);
        assert_eq!(report.schema, SCHEMA_VERSION);

        let zip_bytes = std::fs::read(&report.path).unwrap();
        let (manifest, db_bytes) = validate_backup_zip(&zip_bytes).unwrap();
        assert_eq!(manifest.schema, SCHEMA_VERSION);
        assert_eq!(manifest.blobs.len(), 1);
        assert_eq!(manifest.blobs[0].hash, blob);
        assert!(!db_bytes.is_empty());

        let staged = stage_restore(&db, &root, "dev-a", None, &zip_bytes).unwrap();
        assert!(staged.staged);
        assert!(staged.restart_required);
        assert!(staged.blobs_restored <= 1);
        assert!(root.join("restore-pending.json").is_file());
        drop(db);

        let applied = apply_pending_restore(&root).unwrap().expect("应应用待恢复标记");
        assert_eq!(applied.schema, SCHEMA_VERSION);
        assert!(!root.join("restore-pending.json").exists());
        assert!(root.join("lifeboard.db").is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn 每日自动备份当天只生成一次() {
        let root = temp_root("daily");
        let db = Db::open(root.join("lifeboard.db")).unwrap();
        let first = maybe_create_daily_backup(&db, &root, "dev-a", None).unwrap();
        assert!(first.is_some());
        let second = maybe_create_daily_backup(&db, &root, "dev-a", None).unwrap();
        assert!(second.is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn 健康检查vaccum与保留清理() {
        let root = temp_root("health");
        let db = Db::open(root.join("lifeboard.db")).unwrap();
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO plugin_raw_record(pluginId, date, metricKey, timestamp, value, detail, seq, instanceId) \
                 VALUES ('demo', '2000-01-01', 'steps', 1, 1.0, '{}', 1, '')",
                [],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
        let health = check_health(&db).unwrap();
        assert!(health.ok);
        assert_eq!(health.integrity, "ok");
        assert_eq!(health.schema, SCHEMA_VERSION);

        let vacuum = vacuum_db(&db).unwrap();
        assert!(vacuum.after_freelist <= vacuum.before_freelist);
        assert_eq!(vacuum.auto_vacuum, 2);

        let cleanup = crate::services::storage::cleanup_plugin_data(&db, 30, 30, 0).unwrap();
        assert_eq!(cleanup.raw_records, 1);
        let _ = std::fs::remove_dir_all(&root);
    }
}
