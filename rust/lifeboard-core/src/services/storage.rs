//! 插件业务存储统计与保留策略清理（Phase 3 T3.4）。
//!
//! - 统计：数据库体积/空闲页、关键表行数、内容寻址包与本地备份占用；
//! - 清理：按保留天数删除 `plugin_raw_record`、`plugin_metric_query` 与过期
//!   `plugin_dataset`（数据集自身配额/过期策略仍在发布时生效）。

use crate::db::Db;
use rusqlite::Connection;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const TRACKED_TABLES: &[&str] = &[
    "plugin_package",
    "plugin_package_version",
    "plugin_raw_record",
    "plugin_metric_query",
    "plugin_dataset",
    "plugin_credential",
    "metric",
    "daily_record",
    "log",
];

#[derive(Debug, Clone, Serialize)]
pub struct StorageStats {
    #[serde(rename = "dbSizeBytes")]
    pub db_size_bytes: i64,
    #[serde(rename = "freelistCount")]
    pub freelist_count: i64,
    pub tables: BTreeMap<String, i64>,
    #[serde(rename = "packageFiles")]
    pub package_files: usize,
    #[serde(rename = "packageBytes")]
    pub package_bytes: u64,
    #[serde(rename = "backupFiles")]
    pub backup_files: usize,
    #[serde(rename = "backupBytes")]
    pub backup_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CleanupReport {
    #[serde(rename = "rawRecords")]
    pub raw_records: usize,
    #[serde(rename = "metricQueries")]
    pub metric_queries: usize,
    pub datasets: usize,
}

/// 默认数据根：桌面为 DB 父目录；Android 的 DB 在 `databases/`，数据根是同级 `files/`。
pub fn default_data_root(db: &Db) -> PathBuf {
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

fn dir_usage(dir: &Path, suffix: Option<&str>) -> (usize, u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (0, 0);
    };
    let mut files = 0usize;
    let mut bytes = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if let Some(suffix) = suffix {
            let matched = path
                .file_name()
                .and_then(|name| name.to_str())
                .map(|name| name.ends_with(suffix))
                .unwrap_or(false);
            if !matched {
                continue;
            }
        }
        files += 1;
        bytes += entry.metadata().map(|meta| meta.len()).unwrap_or(0);
    }
    (files, bytes)
}

fn table_count(conn: &Connection, table: &str) -> i64 {
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [table],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if exists == 0 {
        return 0;
    }
    conn.query_row(&format!("SELECT COUNT(*) FROM `{table}`"), [], |row| {
        row.get(0)
    })
    .unwrap_or(0)
}

pub fn storage_stats(db: &Db, data_root: &Path) -> Result<StorageStats, String> {
    let (db_size_bytes, freelist_count, tables) = db.with_writer(|conn| {
        let page_count: i64 = conn
            .query_row("PRAGMA page_count", [], |row| row.get(0))
            .unwrap_or(0);
        let freelist_count: i64 = conn
            .query_row("PRAGMA freelist_count", [], |row| row.get(0))
            .unwrap_or(0);
        let page_size: i64 = conn
            .query_row("PRAGMA page_size", [], |row| row.get(0))
            .unwrap_or(0);
        let mut tables = BTreeMap::new();
        for table in TRACKED_TABLES {
            tables.insert((*table).to_string(), table_count(conn, table));
        }
        Ok((page_count.saturating_mul(page_size), freelist_count, tables))
    })?;
    let packages = data_root.join("plugin-store").join("packages");
    let (package_files, package_bytes) = dir_usage(&packages, Some(".jsplugin"));
    let backups = data_root.join("backups");
    let (backup_files, backup_bytes) = dir_usage(&backups, Some(".lbbackup.zip"));
    Ok(StorageStats {
        db_size_bytes,
        freelist_count,
        tables,
        package_files,
        package_bytes,
        backup_files,
        backup_bytes,
    })
}

/// 按保留天数清理插件原始记录/查询痕迹/过期数据集。
pub fn cleanup_plugin_data(
    db: &Db,
    raw_record_days: i64,
    metric_query_days: i64,
    dataset_days: i64,
) -> Result<CleanupReport, String> {
    let today = chrono::Local::now().date_naive();
    let raw_cutoff = (today - chrono::Duration::days(raw_record_days.max(1)))
        .format("%Y-%m-%d")
        .to_string();
    let query_cutoff = (today - chrono::Duration::days(metric_query_days.max(1)))
        .format("%Y-%m-%d")
        .to_string();
    let dataset_cutoff_ms = chrono::Local::now().timestamp_millis()
        - dataset_days.max(0).saturating_mul(86_400_000);
    db.with_writer(|conn| {
        let raw_records = conn
            .execute(
                "DELETE FROM plugin_raw_record WHERE `date` < ?1",
                [raw_cutoff.as_str()],
            )
            .unwrap_or(0);
        let metric_queries = conn
            .execute(
                "DELETE FROM plugin_metric_query WHERE `date` < ?1",
                [query_cutoff.as_str()],
            )
            .unwrap_or(0);
        let datasets = if dataset_days > 0 {
            conn.execute(
                "DELETE FROM plugin_dataset WHERE `timestamp` < ?1",
                [dataset_cutoff_ms],
            )
            .unwrap_or(0)
        } else {
            0
        };
        Ok(CleanupReport {
            raw_records,
            metric_queries,
            datasets,
        })
    })
}
