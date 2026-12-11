//! 原始明细以一次查询的完整业务组参与合并，不能逐条混合不同设备的列表。

use super::{merge::MergeStats, SyncTables};
use serde_json::{json, Value};
use std::collections::BTreeMap;

type GroupKey = (String, String, String, String);

#[derive(Clone, Default)]
struct Group {
    records: Vec<Value>,
    query: Option<Value>,
}

fn key(row: &Value) -> Option<GroupKey> {
    Some((
        row.get("pluginId")?.as_str()?.to_string(),
        row.get("instanceId").and_then(Value::as_str).unwrap_or("").to_string(),
        row.get("date")?.as_str()?.to_string(),
        row.get("metricKey")?.as_str()?.to_string(),
    ))
}

fn groups(tables: &SyncTables) -> BTreeMap<GroupKey, Group> {
    let mut out: BTreeMap<GroupKey, Group> = BTreeMap::new();
    for record in &tables.plugin_raw_record {
        if let Some(key) = key(record) {
            let mut record = record.clone();
            if let Some(object) = record.as_object_mut() {
                object.remove("id");
            }
            out.entry(key).or_default().records.push(record);
        }
    }
    for query in &tables.plugin_metric_query {
        if let Some(key) = key(query) {
            out.entry(key).or_default().query = Some(query.clone());
        }
    }
    for group in out.values_mut() {
        group.records.sort_by_cached_key(|row| (
            row.get("seq").and_then(Value::as_i64).unwrap_or(0), row.to_string(),
        ));
    }
    out
}

fn content(group: &Group) -> String {
    // 查询时间只用于双端变更的仲裁，不让一次无内容变化的重查掩盖另一端的修改。
    json!({"records": group.records, "queried": group.query.is_some()}).to_string()
}

fn version(group: &Group) -> i64 {
    group.query.as_ref().and_then(|row| row.get("updatedAt")).and_then(Value::as_i64)
        .unwrap_or_else(|| group.records.iter()
            .filter_map(|row| row.get("timestamp").and_then(Value::as_i64)).max().unwrap_or(0))
}

/// 一个组只能完整取自一个端；查询标记存在但记录为空表示成功查询后的清空。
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
        let both_changed = ancestor.as_ref().is_some_and(|old| {
            *old != current_content && *old != incoming_content && current_content != incoming_content
        });
        if both_changed {
            stats.conflicts += 1;
            if stats.conflict_items.len() < 20 {
                stats.conflict_items.push(format!("plugin_raw_record:{}", json!(key)));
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
    out.plugin_raw_record.clear();
    out.plugin_metric_query.clear();
    for group in merged.into_values() {
        out.plugin_raw_record.extend(group.records);
        out.plugin_metric_query.extend(group.query);
    }
}

/// 每个明确携带的组只删除一次，再插入该组全部明细；缺组不代表删除。
pub(super) fn apply(tx: &rusqlite::Transaction<'_>, tables: &SyncTables) -> Result<usize, super::SyncError> {
    let mut rows = 0;
    for ((plugin, instance, date, metric), group) in groups(tables) {
        tx.execute(
            "DELETE FROM plugin_raw_record WHERE pluginId = ? AND instanceId = ? AND date = ? AND metricKey = ?",
            rusqlite::params![plugin, instance, date, metric],
        )?;
        for record in &group.records {
            super::snapshot::write_row(tx, "plugin_raw_record", super::snapshot::as_object(record)?, None, false)?;
            rows += 1;
        }
        if let Some(query) = group.query {
            let mut query = super::snapshot::as_object(&query)?.clone();
            // 组版本是快照元数据，实际表仍沿用跨平台共有的四列结构。
            query.remove("updatedAt");
            super::snapshot::write_row(tx, "plugin_metric_query", &query, None, false)?;
            rows += 1;
        }
    }
    Ok(rows)
}
