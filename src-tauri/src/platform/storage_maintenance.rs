//! Phase 2 启动对账与轻量 GC（桌面端）。
//!
//! 只做文件存在/尺寸检查，不打开 ZIP；完整 contentHash/manifestDigest 校验
//! 与运行时加载由上层继续执行。

use crate::platform::plugin_store;
use lifeboard_core::db::plugin_package::{self, now_millis, TRUST_BROKEN};
use lifeboard_core::db::Db;
use std::collections::HashSet;

#[derive(Debug, Default, Clone)]
pub struct MaintenanceReport {
    pub broken: usize,
    pub pending_cleared: usize,
    pub versions_pruned: usize,
    pub blobs_removed: usize,
}

pub fn reconcile_and_gc(db: &Db) -> Result<MaintenanceReport, String> {
    let mut report = MaintenanceReport::default();
    let now = now_millis();

    for mut pkg in plugin_package::list_packages(db)? {
        if let Some(active) = pkg.active_hash.clone() {
            let version = plugin_package::load_version(db, &pkg.plugin_id, &active)?;
            let file = plugin_store::package_path(&active).ok();
            let missing = match (&version, &file) {
                (None, _) => true,
                (_, None) => true,
                (Some(version), Some(path)) => {
                    let meta = std::fs::metadata(path);
                    match meta {
                        Ok(meta) if meta.is_file() => {
                            version.size_bytes > 0 && meta.len() != version.size_bytes as u64
                        }
                        _ => true,
                    }
                }
            };
            if missing {
                pkg.trust_state = TRUST_BROKEN.to_string();
                pkg.updated_at = now;
                plugin_package::upsert_package(db, &pkg)?;
                report.broken += 1;
            }
        }

        if let Some(pending) = pkg.pending_hash.clone() {
            let version = plugin_package::load_version(db, &pkg.plugin_id, &pending)?;
            let file = plugin_store::package_path(&pending).ok();
            let missing = match (&version, &file) {
                (None, _) => true,
                (_, None) => true,
                (Some(version), Some(path)) => {
                    let meta = std::fs::metadata(path);
                    match meta {
                        Ok(meta) if meta.is_file() => {
                            version.size_bytes > 0 && meta.len() != version.size_bytes as u64
                        }
                        _ => true,
                    }
                }
            };
            if missing {
                pkg.pending_hash = None;
                pkg.updated_at = now;
                plugin_package::upsert_package(db, &pkg)?;
                report.pending_cleared += 1;
            }
        }

        let versions = plugin_package::list_versions(db, &pkg.plugin_id)?;
        let mut keep: HashSet<String> = HashSet::new();
        if let Some(active) = &pkg.active_hash {
            keep.insert(active.clone());
        }
        if let Some(pending) = &pkg.pending_hash {
            keep.insert(pending.clone());
        }
        let mut history = 0usize;
        for version in &versions {
            if keep.contains(&version.blob_hash) {
                continue;
            }
            if history < 2 {
                keep.insert(version.blob_hash.clone());
                history += 1;
            }
        }
        for version in &versions {
            if !keep.contains(&version.blob_hash) {
                plugin_package::delete_version(db, &pkg.plugin_id, &version.blob_hash)?;
                report.versions_pruned += 1;
            }
        }
    }

    let mut referenced: HashSet<String> = HashSet::new();
    for pkg in plugin_package::list_packages(db)? {
        for version in plugin_package::list_versions(db, &pkg.plugin_id)? {
            referenced.insert(version.blob_hash);
        }
    }
    if let Ok(entries) = std::fs::read_dir(plugin_store::packages_dir()) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            let Some(hash) = name.strip_suffix(".jsplugin") else {
                continue;
            };
            if plugin_store::is_valid_blob_hash(hash) && !referenced.contains(hash) {
                crate::platform::files::clear_readonly(&path);
                if std::fs::remove_file(&path).is_ok() {
                    report.blobs_removed += 1;
                }
            }
        }
    }
    plugin_store::cleanup_staging_parts();
    Ok(report)
}
