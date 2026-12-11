//! 数据集镜像整组仲裁，空组状态承载 replace/clear 的删除语义。

use super::{merge::MergeStats, snapshot, SyncError, SyncTables};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

type Key = (String, String, String);

#[derive(Clone, Default)]
struct Group {
    records: Vec<Value>,
    state: Option<Value>,
}

fn key(row: &Value) -> Option<Key> {
    Some((row.get("providerPluginId")?.as_str()?.to_string(),
        row.get("providerInstanceId").and_then(Value::as_str).unwrap_or("").to_string(),
        row.get("datasetKey")?.as_str()?.to_string()))
}

fn groups(tables: &SyncTables) -> BTreeMap<Key, Group> {
    let mut groups: BTreeMap<Key, Group> = BTreeMap::new();
    for row in &tables.plugin_dataset {
        if let Some(key) = key(row) {
            groups.entry(key).or_default().records.push(row.clone());
        }
    }
    for row in &tables.plugin_dataset_state {
        if let Some(key) = key(row) {
            groups.entry(key).or_default().state = Some(row.clone());
        }
    }
    for group in groups.values_mut() {
        group.records.sort_by_cached_key(|row| row.get("recordId").map(Value::to_string).unwrap_or_default());
    }
    groups
}

fn content(group: &Group) -> String {
    let records: Vec<_> = group.records.iter().map(|row| json!({
        "recordId": row.get("recordId"), "schemaVersion": row.get("schemaVersion"),
        "timestamp": row.get("timestamp"), "payload": row.get("payload"),
    })).collect();
    json!(records).to_string()
}

fn version(group: &Group) -> i64 {
    group.state.as_ref().and_then(|row| row.get("updatedAt")).and_then(Value::as_i64)
        .unwrap_or_else(|| group.records.iter().filter_map(|row| row.get("updatedAt").and_then(Value::as_i64)).max().unwrap_or(0))
}

/// 缺组仍表示未共享范围；只有明确导出的空组才传播删除。
pub(super) fn merge(out: &mut SyncTables, base: &SyncTables, remote: &SyncTables, stats: &mut MergeStats) {
    let mut merged = groups(out);
    let base = groups(base);
    for (key, incoming) in groups(remote) {
        let Some(current) = merged.get(&key) else {
            merged.insert(key, incoming);
            continue;
        };
        let current_content = content(current);
        let incoming_content = content(&incoming);
        let ancestor = base.get(&key).map(content);
        if ancestor.as_ref().is_some_and(|old| *old != current_content && *old != incoming_content && current_content != incoming_content) {
            stats.conflicts += 1;
            if stats.conflict_items.len() < 20 {
                stats.conflict_items.push(format!("plugin_dataset:{}", json!(key)));
            }
        }
        let take_incoming = if current_content == incoming_content {
            version(&incoming) > version(current)
        } else if ancestor.as_ref() == Some(&current_content) {
            true
        } else if ancestor.as_ref() == Some(&incoming_content) {
            false
        } else {
            (version(&incoming), &incoming_content) > (version(current), &current_content)
        };
        if take_incoming {
            merged.insert(key, incoming);
        }
    }
    out.plugin_dataset.clear();
    out.plugin_dataset_state.clear();
    for group in merged.into_values() {
        out.plugin_dataset.extend(group.records);
        out.plugin_dataset_state.extend(group.state);
    }
}

pub(super) fn apply(tx: &Transaction<'_>, tables: &SyncTables) -> Result<usize, SyncError> {
    let mut rows = 0;
    for ((provider, instance, dataset), group) in groups(tables) {
        let ids: HashSet<&str> = group.records.iter().filter_map(|row| row.get("recordId").and_then(Value::as_str)).collect();
        let mut statement = tx.prepare("SELECT recordId FROM plugin_dataset WHERE providerPluginId = ? AND providerInstanceId = ? AND datasetKey = ?")?;
        let existing = statement.query_map(params![provider, instance, dataset], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(statement);
        for record in existing {
            if !ids.contains(record.as_str()) {
                tx.execute("DELETE FROM plugin_dataset WHERE providerPluginId = ? AND providerInstanceId = ? AND datasetKey = ? AND recordId = ?",
                    params![provider, instance, dataset, record])?;
            }
        }
        for record in &group.records {
            if snapshot::apply_dataset_record(tx, record)? {
                rows += 1;
            }
        }
        let schema = group.state.as_ref().and_then(|row| row.get("schemaVersion")).and_then(Value::as_i64)
            .or_else(|| group.records.first().and_then(|row| row.get("schemaVersion")).and_then(Value::as_i64)).unwrap_or(0);
        let local: Option<(String, i64)> = tx.query_row(
            "SELECT cursor, lastSeq FROM plugin_dataset_state WHERE providerPluginId = ? AND providerInstanceId = ? AND datasetKey = ?",
            params![provider, instance, dataset], |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?;
        let (cursor, last_seq) = local.unwrap_or_default();
        tx.execute(
            "INSERT OR REPLACE INTO plugin_dataset_state(providerPluginId,providerInstanceId,datasetKey,schemaVersion,cursor,lastSeq,updatedAt) \
             VALUES (?,?,?,?,?,?,?)",
            params![provider, instance, dataset, schema, cursor, last_seq, version(&group)],
        )?;
    }
    Ok(rows)
}
