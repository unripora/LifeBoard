//! 工作流关联在快照中只使用 uid，落地后再绑定当前设备的本地 id。

use super::{snapshot, SyncError};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::collections::HashMap;

fn triggers(row: &Value) -> Vec<Value> {
    row.get("triggersJson").and_then(Value::as_str)
        .and_then(|raw| serde_json::from_str(raw).ok()).unwrap_or_default()
}

/// 同时兼容旧快照：只能用这份快照自身的 id→uid 映射解释旧引用。
pub(super) fn make_portable(rows: &mut [Value]) {
    let uids: HashMap<i64, String> = rows.iter().filter_map(|row| {
        Some((row.get("id")?.as_i64()?, row.get("uid")?.as_str()?.to_string()))
    }).collect();
    for row in rows {
        let mut items = triggers(row);
        for trigger in &mut items {
            if !matches!(trigger.get("type").and_then(Value::as_str), Some("JOB_START" | "JOB_END")) {
                continue;
            }
            let id = trigger.get("refJobId").and_then(Value::as_i64).unwrap_or(0);
            // 新快照里 uid 已是唯一含义；未知 uid 不允许回退猜本地数字 id。
            let uid = trigger.get("refJobUid").and_then(Value::as_str).map(str::to_string)
                .or_else(|| uids.get(&id).cloned()).unwrap_or_default();
            if let Some(object) = trigger.as_object_mut() {
                object.insert("refJobUid".into(), json!(uid));
                object.insert("refJobId".into(), json!(0));
            }
        }
        if let Some(object) = row.as_object_mut() {
            object.insert("triggersJson".into(), json!(serde_json::to_string(&items).expect("触发条件序列化不会失败")));
        }
    }
}

/// 本地编辑可能改变 refJobId；导出前按当前引用重新确定 uid，已失效引用保留原 uid。
pub(super) fn export(rows: &mut [Value]) {
    let uids: HashMap<i64, String> = rows.iter().filter_map(|row| {
        Some((row.get("id")?.as_i64()?, row.get("uid")?.as_str()?.to_string()))
    }).collect();
    for row in rows.iter_mut() {
        let mut items = triggers(row);
        for trigger in &mut items {
            let id = trigger.get("refJobId").and_then(Value::as_i64).unwrap_or(0);
            if let Some(uid) = uids.get(&id) {
                if let Some(object) = trigger.as_object_mut() {
                    object.insert("refJobUid".into(), json!(uid));
                }
            }
        }
        if let Some(object) = row.as_object_mut() {
            object.insert("triggersJson".into(), json!(serde_json::to_string(&items).expect("触发条件序列化不会失败")));
        }
    }
    make_portable(rows);
}

/// 必须先 upsert 全部工作流，再解析引用；不依赖快照行顺序或本地自增 id。
pub(super) fn bind(tx: &Transaction<'_>, rows: &[Value]) -> Result<(), SyncError> {
    for row in rows {
        let uid = row.get("uid").and_then(Value::as_str).ok_or(SyncError::MissingKey("uid"))?;
        let Some(local_id) = snapshot::lookup_local_id(tx, "workflow_job", uid)? else { continue };
        let mut items = triggers(row);
        for trigger in &mut items {
            if !matches!(trigger.get("type").and_then(Value::as_str), Some("JOB_START" | "JOB_END")) {
                continue;
            }
            let reference = trigger.get("refJobUid").and_then(Value::as_str).unwrap_or("");
            // sync_uid 会保留被删除行的映射，必须确认目标实体仍然存活。
            let target: Option<i64> = tx.query_row(
                "SELECT j.id FROM workflow_job j JOIN sync_uid u ON u.localId = j.id \
                 WHERE u.kind = 'workflow_job' AND u.uid = ?",
                [reference], |row| row.get(0),
            ).optional()?;
            if let Some(object) = trigger.as_object_mut() {
                object.insert("refJobId".into(), json!(target.unwrap_or(0)));
            }
        }
        tx.execute("UPDATE workflow_job SET triggersJson = ? WHERE id = ?",
            params![serde_json::to_string(&items)?, local_id])?;
    }
    Ok(())
}
