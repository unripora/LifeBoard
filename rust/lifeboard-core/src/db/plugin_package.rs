//! 插件包元数据与版本缓存（schema v26）。
//!
//! 对应 `shared/src/commonMain/sqldelight/.../PluginPackage.sq`；Rust 侧直接
//! 用 SQL 访问同一组表，保证与 Kotlin 共用 schema。

use crate::db::Db;
use rusqlite::{params, OptionalExtension};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginPackageRow {
    pub plugin_id: String,
    pub active_hash: Option<String>,
    pub pending_hash: Option<String>,
    pub enabled: bool,
    pub trust_state: String,
    pub highest_version_code: i64,
    pub installed_at: i64,
    pub trusted_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginPackageVersionRow {
    pub plugin_id: String,
    pub blob_hash: String,
    pub content_hash: String,
    pub manifest_digest: String,
    pub version_name: String,
    pub version_code: i64,
    pub manifest_json: String,
    pub logo_data_uri: String,
    pub manifest_parser_version: i64,
    pub size_bytes: i64,
    pub installed_at: i64,
    pub trusted_at: Option<i64>,
    pub revoked_at: Option<i64>,
}

pub const TRUST_TRUSTED: &str = "trusted";
pub const TRUST_UNTRUSTED: &str = "untrusted";
pub const TRUST_BROKEN: &str = "broken";
pub const TRUST_NONE: &str = "none";

fn row_from_package(row: &rusqlite::Row<'_>) -> rusqlite::Result<PluginPackageRow> {
    Ok(PluginPackageRow {
        plugin_id: row.get(0)?,
        active_hash: row.get(1)?,
        pending_hash: row.get(2)?,
        enabled: row.get::<_, i64>(3)? != 0,
        trust_state: row.get(4)?,
        highest_version_code: row.get(5)?,
        installed_at: row.get(6)?,
        trusted_at: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

fn row_from_version(row: &rusqlite::Row<'_>) -> rusqlite::Result<PluginPackageVersionRow> {
    Ok(PluginPackageVersionRow {
        plugin_id: row.get(0)?,
        blob_hash: row.get(1)?,
        content_hash: row.get(2)?,
        manifest_digest: row.get(3)?,
        version_name: row.get(4)?,
        version_code: row.get(5)?,
        manifest_json: row.get(6)?,
        logo_data_uri: row.get(7)?,
        manifest_parser_version: row.get(8)?,
        size_bytes: row.get(9)?,
        installed_at: row.get(10)?,
        trusted_at: row.get(11)?,
        revoked_at: row.get(12)?,
    })
}

pub fn load_package(db: &Db, plugin_id: &str) -> Result<Option<PluginPackageRow>, String> {
    db.with_writer(|conn| {
        conn.query_row(
            "SELECT `pluginId`, `activeHash`, `pendingHash`, `enabled`, `trustState`, \
             `highestVersionCode`, `installedAt`, `trustedAt`, `updatedAt` \
             FROM plugin_package WHERE `pluginId` = ?1",
            [plugin_id],
            row_from_package,
        )
        .optional()
        .map_err(|error| error.to_string())
    })
}

pub fn list_packages(db: &Db) -> Result<Vec<PluginPackageRow>, String> {
    db.with_writer(|conn| {
        let mut statement = conn
            .prepare(
                "SELECT `pluginId`, `activeHash`, `pendingHash`, `enabled`, `trustState`, \
                 `highestVersionCode`, `installedAt`, `trustedAt`, `updatedAt` \
                 FROM plugin_package ORDER BY `pluginId` ASC",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], row_from_package)
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        Ok(rows)
    })
}

pub fn upsert_package(db: &Db, row: &PluginPackageRow) -> Result<(), String> {
    db.with_writer(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO plugin_package \
             (`pluginId`, `activeHash`, `pendingHash`, `enabled`, `trustState`, \
              `highestVersionCode`, `installedAt`, `trustedAt`, `updatedAt`) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                row.plugin_id,
                row.active_hash,
                row.pending_hash,
                if row.enabled { 1_i64 } else { 0_i64 },
                row.trust_state,
                row.highest_version_code,
                row.installed_at,
                row.trusted_at,
                row.updated_at,
            ],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
}

pub fn delete_package(db: &Db, plugin_id: &str) -> Result<(), String> {
    db.with_writer(|conn| {
        conn.execute(
            "DELETE FROM plugin_package WHERE `pluginId` = ?1",
            [plugin_id],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
}

pub fn load_version(
    db: &Db,
    plugin_id: &str,
    blob_hash: &str,
) -> Result<Option<PluginPackageVersionRow>, String> {
    db.with_writer(|conn| {
        conn.query_row(
            "SELECT `pluginId`, `blobHash`, `contentHash`, `manifestDigest`, `versionName`, \
             `versionCode`, `manifestJson`, `logoDataUri`, `manifestParserVersion`, `sizeBytes`, \
             `installedAt`, `trustedAt`, `revokedAt` \
             FROM plugin_package_version WHERE `pluginId` = ?1 AND `blobHash` = ?2",
            params![plugin_id, blob_hash],
            row_from_version,
        )
        .optional()
        .map_err(|error| error.to_string())
    })
}

pub fn list_versions(db: &Db, plugin_id: &str) -> Result<Vec<PluginPackageVersionRow>, String> {
    db.with_writer(|conn| {
        let mut statement = conn
            .prepare(
                "SELECT `pluginId`, `blobHash`, `contentHash`, `manifestDigest`, `versionName`, \
                 `versionCode`, `manifestJson`, `logoDataUri`, `manifestParserVersion`, `sizeBytes`, \
                 `installedAt`, `trustedAt`, `revokedAt` \
                 FROM plugin_package_version WHERE `pluginId` = ?1 \
                 ORDER BY `installedAt` DESC, `blobHash` ASC",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([plugin_id], row_from_version)
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        Ok(rows)
    })
}

pub fn upsert_version(db: &Db, version: &PluginPackageVersionRow) -> Result<(), String> {
    db.with_writer(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO plugin_package_version \
             (`pluginId`, `blobHash`, `contentHash`, `manifestDigest`, `versionName`, \
              `versionCode`, `manifestJson`, `logoDataUri`, `manifestParserVersion`, `sizeBytes`, \
              `installedAt`, `trustedAt`, `revokedAt`) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                version.plugin_id,
                version.blob_hash,
                version.content_hash,
                version.manifest_digest,
                version.version_name,
                version.version_code,
                version.manifest_json,
                version.logo_data_uri,
                version.manifest_parser_version,
                version.size_bytes,
                version.installed_at,
                version.trusted_at,
                version.revoked_at,
            ],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
}

pub fn delete_versions(db: &Db, plugin_id: &str) -> Result<(), String> {
    db.with_writer(|conn| {
        conn.execute(
            "DELETE FROM plugin_package_version WHERE `pluginId` = ?1",
            [plugin_id],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
}

pub fn delete_version(db: &Db, plugin_id: &str, blob_hash: &str) -> Result<(), String> {
    db.with_writer(|conn| {
        conn.execute(
            "DELETE FROM plugin_package_version WHERE `pluginId` = ?1 AND `blobHash` = ?2",
            params![plugin_id, blob_hash],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
}

/// 把版本写成待确认；不改变 active、不改 `highestVersionCode`。
///
/// 返回更新后的 `plugin_package` 行；升级时保持 active 版本继续运行。
pub fn mark_pending(
    db: &Db,
    version: &PluginPackageVersionRow,
) -> Result<PluginPackageRow, String> {
    let now = now_millis();
    db.with_writer(|conn| {
        let tx = conn.unchecked_transaction().map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT OR REPLACE INTO plugin_package_version \
             (`pluginId`, `blobHash`, `contentHash`, `manifestDigest`, `versionName`, \
              `versionCode`, `manifestJson`, `logoDataUri`, `manifestParserVersion`, `sizeBytes`, \
              `installedAt`, `trustedAt`, `revokedAt`) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, NULL)",
            params![
                version.plugin_id,
                version.blob_hash,
                version.content_hash,
                version.manifest_digest,
                version.version_name,
                version.version_code,
                version.manifest_json,
                version.logo_data_uri,
                version.manifest_parser_version,
                version.size_bytes,
                version.installed_at,
            ],
        )
        .map_err(|error| error.to_string())?;

        let existing: Option<PluginPackageRow> = tx
            .query_row(
                "SELECT `pluginId`, `activeHash`, `pendingHash`, `enabled`, `trustState`, \
                 `highestVersionCode`, `installedAt`, `trustedAt`, `updatedAt` \
                 FROM plugin_package WHERE `pluginId` = ?1",
                [version.plugin_id.as_str()],
                row_from_package,
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let next = match existing {
            Some(mut row) => {
                row.pending_hash = Some(version.blob_hash.clone());
                row.updated_at = now;
                row
            }
            None => PluginPackageRow {
                plugin_id: version.plugin_id.clone(),
                active_hash: None,
                pending_hash: Some(version.blob_hash.clone()),
                enabled: true,
                trust_state: TRUST_NONE.to_string(),
                highest_version_code: 0,
                installed_at: now,
                trusted_at: None,
                updated_at: now,
            },
        };
        tx.execute(
            "INSERT OR REPLACE INTO plugin_package \
             (`pluginId`, `activeHash`, `pendingHash`, `enabled`, `trustState`, \
              `highestVersionCode`, `installedAt`, `trustedAt`, `updatedAt`) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                next.plugin_id,
                next.active_hash,
                next.pending_hash,
                if next.enabled { 1_i64 } else { 0_i64 },
                next.trust_state,
                next.highest_version_code,
                next.installed_at,
                next.trusted_at,
                next.updated_at,
            ],
        )
        .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(next)
    })
}

/// 用户确认信任 pending 版本：切 active、清 pending、推进防降级基线。
pub fn trust_pending(db: &Db, plugin_id: &str, blob_hash: &str) -> Result<PluginPackageRow, String> {
    let now = now_millis();
    db.with_writer(|conn| {
        let tx = conn.unchecked_transaction().map_err(|error| error.to_string())?;
        let version: PluginPackageVersionRow = tx
            .query_row(
                "SELECT `pluginId`, `blobHash`, `contentHash`, `manifestDigest`, `versionName`, \
                 `versionCode`, `manifestJson`, `logoDataUri`, `manifestParserVersion`, `sizeBytes`, \
                 `installedAt`, `trustedAt`, `revokedAt` \
                 FROM plugin_package_version WHERE `pluginId` = ?1 AND `blobHash` = ?2",
                params![plugin_id, blob_hash],
                row_from_version,
            )
            .map_err(|error| format!("找不到待信任版本：{error}"))?;
        let existing: Option<PluginPackageRow> = tx
            .query_row(
                "SELECT `pluginId`, `activeHash`, `pendingHash`, `enabled`, `trustState`, \
                 `highestVersionCode`, `installedAt`, `trustedAt`, `updatedAt` \
                 FROM plugin_package WHERE `pluginId` = ?1",
                [plugin_id],
                row_from_package,
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let row = existing.unwrap_or(PluginPackageRow {
            plugin_id: plugin_id.to_string(),
            active_hash: None,
            pending_hash: None,
            enabled: true,
            trust_state: TRUST_NONE.to_string(),
            highest_version_code: 0,
            installed_at: now,
            trusted_at: None,
            updated_at: now,
        });
        let next = PluginPackageRow {
            plugin_id: plugin_id.to_string(),
            active_hash: Some(blob_hash.to_string()),
            pending_hash: None,
            enabled: true,
            trust_state: TRUST_TRUSTED.to_string(),
            highest_version_code: row.highest_version_code.max(version.version_code),
            installed_at: row.installed_at,
            trusted_at: Some(now),
            updated_at: now,
        };
        tx.execute(
            "UPDATE plugin_package_version SET `trustedAt` = ?1, `revokedAt` = NULL \
             WHERE `pluginId` = ?2 AND `blobHash` = ?3",
            params![now, plugin_id, blob_hash],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT OR REPLACE INTO plugin_package \
             (`pluginId`, `activeHash`, `pendingHash`, `enabled`, `trustState`, \
              `highestVersionCode`, `installedAt`, `trustedAt`, `updatedAt`) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                next.plugin_id,
                next.active_hash,
                next.pending_hash,
                if next.enabled { 1_i64 } else { 0_i64 },
                next.trust_state,
                next.highest_version_code,
                next.installed_at,
                next.trusted_at,
                next.updated_at,
            ],
        )
        .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(next)
    })
}

/// v26 信任判定结论。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PackageTrustVerdict {
    Trusted,
    Untrusted,
    Unsigned,
    Rejected(String),
}

/// 判定新包能否复用当前信任：必须同时匹配 active 的 contentHash 与
/// manifestDigest，且版本不倒退；只改 manifest 会返回 Untrusted。
pub fn evaluate_incoming(
    db: &Db,
    plugin_id: &str,
    content_hash: &str,
    manifest_digest: &str,
    version_code: i64,
) -> Result<PackageTrustVerdict, String> {
    let normalized_hash = content_hash.trim().to_ascii_uppercase();
    if normalized_hash.is_empty() {
        return Ok(PackageTrustVerdict::Unsigned);
    }
    let Some(pkg) = load_package(db, plugin_id)? else {
        return Ok(PackageTrustVerdict::Untrusted);
    };
    if pkg.highest_version_code > 0 && version_code < pkg.highest_version_code {
        return Ok(PackageTrustVerdict::Rejected(format!(
            "版本号 {version_code} 低于已安装的 {}，拒绝降级安装",
            pkg.highest_version_code
        )));
    }
    if pkg.trust_state != TRUST_TRUSTED {
        return Ok(PackageTrustVerdict::Untrusted);
    }
    let Some(active_hash) = pkg.active_hash.as_deref() else {
        return Ok(PackageTrustVerdict::Untrusted);
    };
    let Some(active) = load_version(db, plugin_id, active_hash)? else {
        return Ok(PackageTrustVerdict::Untrusted);
    };
    let same_content = active.content_hash.eq_ignore_ascii_case(&normalized_hash);
    let same_manifest = active
        .manifest_digest
        .eq_ignore_ascii_case(manifest_digest.trim());
    if same_content && same_manifest {
        Ok(PackageTrustVerdict::Trusted)
    } else {
        Ok(PackageTrustVerdict::Untrusted)
    }
}

/// 撤销信任：清空 active，保留版本记录与防降级基线。
pub fn revoke_trust(db: &Db, plugin_id: &str) -> Result<(), String> {
    let now = now_millis();
    db.with_writer(|conn| {
        let tx = conn.unchecked_transaction().map_err(|error| error.to_string())?;
        let active: Option<String> = tx
            .query_row(
                "SELECT `activeHash` FROM plugin_package WHERE `pluginId` = ?1",
                [plugin_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?
            .flatten();
        if let Some(hash) = active {
            tx.execute(
                "UPDATE plugin_package_version SET `revokedAt` = ?1 \
                 WHERE `pluginId` = ?2 AND `blobHash` = ?3",
                params![now, plugin_id, hash],
            )
            .map_err(|error| error.to_string())?;
        }
        tx.execute(
            "UPDATE plugin_package SET `activeHash` = NULL, `trustState` = ?1, \
             `updatedAt` = ?2 WHERE `pluginId` = ?3",
            params![TRUST_UNTRUSTED, now, plugin_id],
        )
        .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())
    })
}
