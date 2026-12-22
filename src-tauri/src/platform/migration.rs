//! 旧存储 → SQLite（schema v26）的一次性迁移（桌面端）。
//!
//! Phase 1 只写入新表与 `plugin-store`，不切换运行时读取路径；旧代码仍读旧
//! 注册表 / `js-plugins/`，因此迁移可以在后台运行，失败不会影响旧流程。
//!
//! 迁移内容：
//! - 旧 `PrefsSettingsStore` 全部键（含过渡期 `plugin_trust.*`）→ `app_setting`
//!   （布尔键按已知键类型规范化，其余为 string）；
//! - 旧 `plugin_trust.*` 与 `~/.lifeboard/js-plugins/*.jsplugin` → `plugin_package`
//!   / `plugin_package_version`，并把包复制到 `~/.lifeboard/plugin-store/packages/`；
//! - 迁移标志 `storage.migration.v26 = done` 仅在全部写入成功后提交。

use crate::platform::plugin_store;
use crate::platform::prefs::PrefsSettingsStore;
use crate::platform::files;
use lifeboard_core::db::plugin_package::{
    now_millis, PluginPackageRow, PluginPackageVersionRow, TRUST_NONE, TRUST_TRUSTED,
    TRUST_UNTRUSTED,
};
use lifeboard_core::db::Db;
use lifeboard_core::platform::settings_keys;
use lifeboard_core::plugins::package;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::Path;

pub const MIGRATION_FLAG: &str = "storage.migration.v26";
const MANIFEST_PARSER_VERSION: i64 = 1;

#[derive(Debug, Default, Clone)]
pub struct MigrationReport {
    pub already_done: bool,
    pub settings: usize,
    pub packages: usize,
    pub trusted_packages: usize,
    pub skipped_packages: usize,
}

fn normalize_bool_or_string(key: &str, value: &str) -> (String, String) {
    settings_keys::normalize(key, value)
}

/// 旧信任集合用 `\n` 分隔；同时兼容历史损坏值里字面量 `\u000a`。
fn decode_legacy_set(raw: &str) -> BTreeSet<String> {
    raw.split(['\n', '\r'])
        .flat_map(|item| item.split("\\u000a"))
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect()
}

fn read_manifest_from_zip(path: &Path) -> Result<(Vec<u8>, String), String> {
    let file = std::fs::File::open(path)
        .map_err(|error| format!("打开插件包失败（{}）：{error}", path.display()))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("解析 ZIP 失败（{}）：{error}", path.display()))?;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("读取 ZIP 条目失败：{error}"))?;
        if entry.name() == "manifest.json" {
            let mut bytes = Vec::new();
            entry
                .read_to_end(&mut bytes)
                .map_err(|error| format!("读取 manifest.json 失败：{error}"))?;
            let text = String::from_utf8_lossy(&bytes).into_owned();
            return Ok((bytes, text));
        }
    }
    Err("插件包缺少 manifest.json".to_string())
}

fn migration_done(db: &Db) -> bool {
    db.with_writer(|conn| {
        let value: Option<String> = conn
            .query_row(
                "SELECT `value` FROM app_setting WHERE `key` = ?1",
                [MIGRATION_FLAG],
                |row| row.get(0),
            )
            .ok();
        Ok(value.as_deref() == Some("done"))
    })
    .unwrap_or(false)
}

/// 执行一次迁移；幂等，已完成直接返回。
pub fn migrate_legacy_storage(
    db: &Db,
    old_settings: &PrefsSettingsStore,
) -> Result<MigrationReport, String> {
    let snapshot: BTreeMap<String, String> = old_settings.snapshot().into_iter().collect();
    migrate_legacy_storage_from_snapshot(db, snapshot)
}

/// 以已导出的旧设置快照执行迁移（便于测试与后续复用）。
pub fn migrate_legacy_storage_from_snapshot(
    db: &Db,
    snapshot: BTreeMap<String, String>,
) -> Result<MigrationReport, String> {
    if migration_done(db) {
        return Ok(MigrationReport {
            already_done: true,
            ..Default::default()
        });
    }

    // 上次中断残留的 .part 先清理，避免与新复制文件混淆
    plugin_store::cleanup_staging_parts();
    let trusted_keys = decode_legacy_set(
        snapshot
            .get("plugin_trust.trusted_identities")
            .map(String::as_str)
            .unwrap_or(""),
    );
    let installed_names = decode_legacy_set(
        snapshot
            .get("plugin_trust.installed")
            .map(String::as_str)
            .unwrap_or(""),
    );

    let mut settings_rows: Vec<(String, String, String)> = Vec::new();
    for (key, raw) in &snapshot {
        // Phase 2 设置先切 DB 时，旧的 PluginTrustStore 仍通过 SettingsStore 读写
        // `plugin_trust.*` 键；这些键一并迁移，后续信任模型切换后再清理。
        let (value, value_type) = normalize_bool_or_string(key, raw);
        settings_rows.push((key.clone(), value, value_type));
    }

    let now = now_millis();
    let mut packages: Vec<PluginPackageRow> = Vec::new();
    let mut versions: Vec<PluginPackageVersionRow> = Vec::new();
    let mut skipped_packages = 0usize;

    for archive_name in files::list_archives(files::JS_SUFFIX) {
        let path = match files::archive_path(&archive_name) {
            Ok(path) => path,
            Err(_) => {
                skipped_packages += 1;
                continue;
            }
        };
        let bytes = match std::fs::read(&path) {
            Ok(bytes) if !bytes.is_empty() => bytes,
            _ => {
                skipped_packages += 1;
                continue;
            }
        };
        let loaded = match package::load(&path) {
            Ok(package) => package,
            Err(error) => {
                eprintln!("[migration] 跳过无法解析的旧插件包 {archive_name}：{error}");
                skipped_packages += 1;
                continue;
            }
        };
        let (manifest_bytes, manifest_json) = match read_manifest_from_zip(&path) {
            Ok(value) => value,
            Err(error) => {
                eprintln!("[migration] 跳过缺少 manifest 的旧插件包 {archive_name}：{error}");
                skipped_packages += 1;
                continue;
            }
        };
        let blob_hash = plugin_store::sha256_hex(&bytes);
        let manifest_digest = plugin_store::sha256_hex(&manifest_bytes);
        if plugin_store::store_blob_bytes(&blob_hash, &bytes).is_err() {
            skipped_packages += 1;
            continue;
        }

        let plugin_id = loaded.manifest.id.clone();
        // 统一标准包名，保证 DB 优先盘点/运行时按 `{pluginId}.jsplugin` 能找到包
        let standard_name = format!("{plugin_id}{}", files::JS_SUFFIX);
        if archive_name != standard_name {
            if let Ok(standard_path) = files::archive_path(&standard_name) {
                if !standard_path.is_file() {
                    let _ = std::fs::write(&standard_path, &bytes);
                }
            }
        }
        let content_hash = loaded.content_hash.to_uppercase();
        let trust_key = format!("{plugin_id}|{content_hash}");
        let trusted = trusted_keys.contains(&trust_key);
        let installed = installed_names.contains(&plugin_id);
        let previous_version = snapshot
            .get(&format!("plugin_trust.version_{plugin_id}"))
            .and_then(|raw| raw.parse::<i64>().ok());
        let highest_version = previous_version
            .unwrap_or(if trusted { loaded.manifest.version_code } else { 0 })
            .max(if trusted { loaded.manifest.version_code } else { 0 });

        let (trust_state, active_hash, pending_hash, trusted_at) = if trusted {
            (
                TRUST_TRUSTED.to_string(),
                Some(blob_hash.clone()),
                None,
                Some(now),
            )
        } else {
            (
                if installed {
                    TRUST_UNTRUSTED.to_string()
                } else {
                    TRUST_NONE.to_string()
                },
                None,
                Some(blob_hash.clone()),
                None,
            )
        };

        packages.push(PluginPackageRow {
            plugin_id: plugin_id.clone(),
            active_hash,
            pending_hash,
            enabled: true,
            trust_state,
            highest_version_code: highest_version,
            installed_at: now,
            trusted_at,
            updated_at: now,
        });
        versions.push(PluginPackageVersionRow {
            plugin_id,
            blob_hash,
            content_hash,
            manifest_digest,
            version_name: loaded.manifest.version.clone(),
            version_code: loaded.manifest.version_code,
            manifest_json,
            logo_data_uri: loaded.logo_data_uri.clone().unwrap_or_default(),
            manifest_parser_version: MANIFEST_PARSER_VERSION,
            size_bytes: bytes.len() as i64,
            installed_at: now,
            trusted_at,
            revoked_at: None,
        });
    }

    let settings_count = settings_rows.len();
    let package_count = packages.len();
    let trusted_count = packages
        .iter()
        .filter(|row| row.trust_state == TRUST_TRUSTED)
        .count();

    db.with_writer(|conn| {
        let tx = conn
            .unchecked_transaction()
            .map_err(|error| format!("开启迁移事务失败：{error}"))?;
        for (key, value, value_type) in &settings_rows {
            tx.execute(
                "INSERT OR REPLACE INTO app_setting (`key`, `value`, `valueType`, `updatedAt`) \
                 VALUES (?1, ?2, ?3, ?4)",
                (key.as_str(), value.as_str(), value_type.as_str(), now),
            )
            .map_err(|error| format!("写入设置 {key} 失败：{error}"))?;
        }
        for row in &packages {
            tx.execute(
                "INSERT OR REPLACE INTO plugin_package \
                 (`pluginId`, `activeHash`, `pendingHash`, `enabled`, `trustState`, \
                  `highestVersionCode`, `installedAt`, `trustedAt`, `updatedAt`) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                (
                    row.plugin_id.as_str(),
                    row.active_hash.as_deref(),
                    row.pending_hash.as_deref(),
                    if row.enabled { 1_i64 } else { 0_i64 },
                    row.trust_state.as_str(),
                    row.highest_version_code,
                    row.installed_at,
                    row.trusted_at,
                    row.updated_at,
                ),
            )
            .map_err(|error| format!("写入插件包 {} 失败：{error}", row.plugin_id))?;
        }
        for version in &versions {
            tx.execute(
                "INSERT OR REPLACE INTO plugin_package_version \
                 (`pluginId`, `blobHash`, `contentHash`, `manifestDigest`, `versionName`, \
                  `versionCode`, `manifestJson`, `logoDataUri`, `manifestParserVersion`, `sizeBytes`, \
                  `installedAt`, `trustedAt`, `revokedAt`) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                (
                    version.plugin_id.as_str(),
                    version.blob_hash.as_str(),
                    version.content_hash.as_str(),
                    version.manifest_digest.as_str(),
                    version.version_name.as_str(),
                    version.version_code,
                    version.manifest_json.as_str(),
                    version.logo_data_uri.as_str(),
                    version.manifest_parser_version,
                    version.size_bytes,
                    version.installed_at,
                    version.trusted_at,
                    version.revoked_at,
                ),
            )
            .map_err(|error| format!("写入插件版本 {} 失败：{error}", version.plugin_id))?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO app_setting (`key`, `value`, `valueType`, `updatedAt`) \
             VALUES (?1, ?2, 'string', ?3)",
            (MIGRATION_FLAG, "done", now),
        )
        .map_err(|error| format!("写入迁移标志失败：{error}"))?;
        tx.commit().map_err(|error| format!("提交迁移失败：{error}"))
    })?;

    // 正式 blob 已按内容寻址落盘；清理可能残留的 staging 文件
    plugin_store::cleanup_staging_parts();

    Ok(MigrationReport {
        already_done: false,
        settings: settings_count,
        packages: package_count,
        trusted_packages: trusted_count,
        skipped_packages,
    })
}
