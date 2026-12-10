//! 本地删除标记与同步落库。

use rusqlite::{params, Transaction};
use serde_json::Value;

use super::{snapshot::lookup_local_id, SyncError};

/// 自增表只有已导出过的行才有远端副本。
pub(crate) fn record_uid_delete(tx: &Transaction<'_>, kind: &str, id: i64) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO sync_tombstone(kind,uid,deletedAt)
         SELECT kind, uid, CAST(strftime('%s','now') AS INTEGER) * 1000
         FROM sync_uid WHERE kind = ? AND localId = ?",
        params![kind, id],
    )?;
    Ok(())
}

pub(crate) fn record_key_delete(tx: &Transaction<'_>, kind: &str, key: &str) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO sync_tombstone(kind,uid,deletedAt)
         VALUES (?,?,CAST(strftime('%s','now') AS INTEGER) * 1000)",
        params![kind, key],
    )?;
    Ok(())
}

pub(super) fn apply_deletions(tx: &Transaction<'_>, tombstones: &[Value]) -> Result<(), SyncError> {
    for row in tombstones {
        let kind = row.get("kind").and_then(Value::as_str).ok_or(SyncError::MissingKey("kind"))?;
        let uid = row.get("uid").and_then(Value::as_str).ok_or(SyncError::MissingKey("uid"))?;
        let deleted_at = row.get("deletedAt").and_then(Value::as_i64)
            .ok_or(SyncError::MissingKey("deletedAt"))?;
        match kind {
            "task" | "capture_rule" | "custom_source" | "workflow_job" => {
                let Some(id) = lookup_local_id(tx, kind, uid)? else {
                    continue;
                };
                let deleted = tx.execute(
                    &format!("DELETE FROM {kind} WHERE id = ? AND updatedAt <= ?"),
                    params![id, deleted_at],
                )?;
                if deleted > 0 && kind == "task" {
                    tx.execute("DELETE FROM daily_record WHERE taskId = ?", [id])?;
                    tx.execute("DELETE FROM streak WHERE taskId = ?", [id])?;
                }
            }
            "dashboard_tab" => {
                tx.execute("DELETE FROM dashboard_tab WHERE tabId = ? AND updatedAt <= ?", params![uid, deleted_at])?;
            }
            "dashboard_card" => {
                tx.execute("DELETE FROM dashboard_card WHERE cardId = ? AND updatedAt <= ?", params![uid, deleted_at])?;
            }
            _ => {}
        }
    }
    Ok(())
}
