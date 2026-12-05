//! 同步快照用稳定 UID 关联自建数据源，本地表仍沿用 CUSTOM_<id>。

use std::collections::HashMap;

use rusqlite::Connection;
use serde_json::Value;

use super::{SyncError, SyncTables};
use crate::services::source::parse_custom_id;

const SYNC_PREFIX: &str = "CUSTOM_UID_";

pub(super) fn make_portable(tables: &mut SyncTables) {
    let by_id: HashMap<_, _> = tables.custom_source.iter().filter_map(|row| {
        Some((row.get("id")?.as_i64()?, row.get("uid")?.as_str()?.to_owned()))
    }).collect();
    rewrite(tables, |key| {
        let id = parse_custom_id(key)?;
        Some(match by_id.get(&id) {
            Some(uid) => format!("{SYNC_PREFIX}{uid}"),
            // 旧数据可能已经缺少来源。保留为不可解析的引用，避免命中另一台设备的同编号数据源。
            None => format!("CUSTOM_MISSING_{id}"),
        })
    });
}

pub(super) fn bind_to_local(conn: &Connection, tables: &mut SyncTables) -> Result<(), SyncError> {
    let mut stmt = conn.prepare(
        "SELECT u.uid, s.id FROM sync_uid u
         JOIN custom_source s ON s.id = u.localId WHERE u.kind = 'custom_source'",
    )?;
    let by_uid = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    rewrite(tables, |key| {
        let id = by_uid.get(key.strip_prefix(SYNC_PREFIX)?)?;
        Some(format!("CUSTOM_{id}"))
    });
    Ok(())
}

fn rewrite(tables: &mut SyncTables, resolve: impl Fn(&str) -> Option<String>) {
    for (rows, field) in [
        (&mut tables.task, "sourceType"),
        (&mut tables.capture_rule, "sourceName"),
        (&mut tables.metric, "sourceType"),
        (&mut tables.metric_meta, "sourceType"),
        (&mut tables.dashboard_card, "sourceKey"),
    ] {
        for row in rows {
            rewrite_field(row, field, &resolve);
        }
    }
    for card in &mut tables.dashboard_card {
        if card.get("type").and_then(Value::as_str) != Some("CHART") {
            continue;
        }
        let Some(raw) = card.get_mut("configJson") else { continue };
        let Some(mut config) = raw.as_str().and_then(|raw| serde_json::from_str::<Value>(raw).ok()) else {
            continue;
        };
        let Some(series) = config.get_mut("series").and_then(Value::as_array_mut) else { continue };
        let mut changed = false;
        for item in series {
            changed |= rewrite_field(item, "source", &resolve);
        }
        if changed {
            *raw = Value::String(config.to_string());
        }
    }
}

fn rewrite_field(row: &mut Value, field: &str, resolve: &impl Fn(&str) -> Option<String>) -> bool {
    let Some(value) = row.get_mut(field) else { return false };
    let Some(key) = value.as_str().and_then(resolve) else { return false };
    *value = Value::String(key);
    true
}
