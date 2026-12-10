//! 三方合并：以本地为累加器，逐个并入远端快照。
//!
//! 规则：
//! - 行级 LWW：`updatedAt` 大者胜；时间相等时按同步字段确定性择优，避免设备分叉。
//! - `daily_record.completed` 取并集：打卡只会「打上」，不会因为另一台设备记录未完成而撤销。
//! - 删除靠 `sync_tombstone` 传播：墓碑时间不早于行的更新时间，就把该行剔除。
//! - 设置项三方比较：本地没改取远端，远端没改保留本地，都改则本地优先并计一次冲突。

use serde_json::Value;
use std::collections::{BTreeMap, HashMap};

use super::{SyncError, SyncSnapshot};

/// 墓碑保留时长：超过这个时间的删除记录不再参与合并。
///
/// 太短会让长期离线的设备复活已删数据；太长则墓碑无限增长。
/// 90 天是常见的折中：离线超过 90 天的设备重新接入时按「新数据」处理。
pub const TOMBSTONE_TTL_MS: i64 = 90 * 24 * 60 * 60 * 1000;

/// 冲突列表最多保留多少条，避免快照与界面被大量冲突撑爆。
const MAX_CONFLICT_ITEMS: usize = 20;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MergeStats {
    /// 双端都改过的行数（按本地优先处理）。
    pub conflicts: usize,
    /// 被墓碑删除的行数。
    pub deleted: usize,
    /// 冲突行的简要标识（`表:键`，最多 [`MAX_CONFLICT_ITEMS`] 条），供界面展示。
    pub conflict_items: Vec<String>,
}

pub fn merge_snapshots(
    base: &SyncSnapshot,
    local: &SyncSnapshot,
    remotes: &[SyncSnapshot],
) -> Result<(SyncSnapshot, MergeStats), SyncError> {
    let mut merged = local.clone();
    let mut stats = MergeStats::default();
    for remote in remotes {
        merge_into(&mut merged, base, remote, &mut stats);
    }
    filter_tombstones(&mut merged, &mut stats);
    prune_tombstones(&mut merged);
    Ok((merged, stats))
}

fn merge_into(out: &mut SyncSnapshot, base: &SyncSnapshot, remote: &SyncSnapshot, stats: &mut MergeStats) {
    out.tables.task = merge_rows(
        &out.tables.task,
        &base.tables.task,
        &remote.tables.task,
        "task",
        key_uid,
        "updatedAt",
        false,
        stats,
    );
    out.tables.capture_rule = merge_rows(
        &out.tables.capture_rule,
        &base.tables.capture_rule,
        &remote.tables.capture_rule,
        "capture_rule",
        key_uid,
        "updatedAt",
        false,
        stats,
    );
    out.tables.custom_source = merge_rows(
        &out.tables.custom_source,
        &base.tables.custom_source,
        &remote.tables.custom_source,
        "custom_source",
        key_uid,
        "updatedAt",
        false,
        stats,
    );
    out.tables.daily_record = merge_rows(
        &out.tables.daily_record,
        &base.tables.daily_record,
        &remote.tables.daily_record,
        "daily_record",
        key_daily_record,
        "updatedAt",
        true,
        stats,
    );
    out.tables.metric = merge_rows(
        &out.tables.metric,
        &base.tables.metric,
        &remote.tables.metric,
        "metric",
        key_metric,
        "updatedAt",
        false,
        stats,
    );
    out.tables.metric_meta = merge_rows(
        &out.tables.metric_meta,
        &base.tables.metric_meta,
        &remote.tables.metric_meta,
        "metric_meta",
        key_source_type,
        "updatedAt",
        false,
        stats,
    );
    out.tables.dashboard_tab = merge_rows(
        &out.tables.dashboard_tab,
        &base.tables.dashboard_tab,
        &remote.tables.dashboard_tab,
        "dashboard_tab",
        key_tab_id,
        "updatedAt",
        false,
        stats,
    );
    out.tables.dashboard_card = merge_rows(
        &out.tables.dashboard_card,
        &base.tables.dashboard_card,
        &remote.tables.dashboard_card,
        "dashboard_card",
        key_card_id,
        "updatedAt",
        false,
        stats,
    );
    out.tables.workflow_job = merge_rows(
        &out.tables.workflow_job,
        &base.tables.workflow_job,
        &remote.tables.workflow_job,
        "workflow_job",
        key_uid,
        "updatedAt",
        false,
        stats,
    );
    out.tables.sync_tombstone = merge_rows(
        &out.tables.sync_tombstone,
        &base.tables.sync_tombstone,
        &remote.tables.sync_tombstone,
        "sync_tombstone",
        key_tombstone,
        "deletedAt",
        false,
        stats,
    );
    out.tables.plugin_instance = merge_rows(
        &out.tables.plugin_instance,
        &base.tables.plugin_instance,
        &remote.tables.plugin_instance,
        "plugin_instance",
        key_plugin_instance,
        "updatedAt",
        false,
        stats,
    );
    out.tables.plugin_credential = merge_rows(
        &out.tables.plugin_credential,
        &base.tables.plugin_credential,
        &remote.tables.plugin_credential,
        "plugin_credential",
        key_plugin_credential,
        "updatedAt",
        false,
        stats,
    );
    out.tables.plugin_credential_hint = merge_rows(
        &out.tables.plugin_credential_hint,
        &base.tables.plugin_credential_hint,
        &remote.tables.plugin_credential_hint,
        "plugin_credential_hint",
        key_plugin_credential,
        "updatedAt",
        false,
        stats,
    );
    out.tables.plugin_raw_record = merge_rows(
        &out.tables.plugin_raw_record,
        &base.tables.plugin_raw_record,
        &remote.tables.plugin_raw_record,
        "plugin_raw_record",
        key_plugin_raw,
        "timestamp",
        false,
        stats,
    );
    out.tables.plugin_metric_query = merge_rows(
        &out.tables.plugin_metric_query,
        &base.tables.plugin_metric_query,
        &remote.tables.plugin_metric_query,
        "plugin_metric_query",
        key_plugin_raw,
        "date",
        false,
        stats,
    );
    out.tables.plugin_dataset = merge_rows(
        &out.tables.plugin_dataset,
        &base.tables.plugin_dataset,
        &remote.tables.plugin_dataset,
        "plugin_dataset",
        key_plugin_dataset,
        "updatedAt",
        false,
        stats,
    );
    out.settings = merge_settings(&base.settings, &out.settings, &remote.settings, stats);
}

fn merge_rows(
    accumulator: &[Value],
    base: &[Value],
    remote: &[Value],
    kind: &str,
    key: fn(&Value) -> Option<String>,
    timestamp_field: &str,
    union_completed: bool,
    stats: &mut MergeStats,
) -> Vec<Value> {
    let mut merged: BTreeMap<String, Value> = accumulator
        .iter()
        .filter_map(|row| key(row).map(|key| (key, row.clone())))
        .collect();
    let base_by_key: HashMap<String, Value> = base
        .iter()
        .filter_map(|row| key(row).map(|key| (key, row.clone())))
        .collect();

    for row in remote {
        let Some(row_key) = key(row) else {
            continue;
        };
        match merged.get(&row_key).cloned() {
            None => {
                merged.insert(row_key, row.clone());
            }
            Some(current) => {
                let incoming_at = timestamp_of(row, timestamp_field);
                let current_at = timestamp_of(&current, timestamp_field);
                // `id` 是设备本地自增值，不属于同步内容；不能让它制造伪冲突或影响并列选择。
                let incoming_key = sync_row_key(row);
                let current_key = sync_row_key(&current);
                let both_changed = base_by_key
                    .get(&row_key)
                    .map(|base_row| {
                        let base_key = sync_row_key(base_row);
                        base_key != current_key && base_key != incoming_key && current_key != incoming_key
                    })
                    .unwrap_or(false);

                if both_changed {
                    stats.conflicts += 1;
                    if stats.conflict_items.len() < MAX_CONFLICT_ITEMS {
                        stats.conflict_items.push(format!("{kind}:{row_key}"));
                    }
                }

                if incoming_at > current_at
                    || (incoming_at == current_at
                        && incoming_wins_tie(base_by_key.get(&row_key), &current, row, union_completed))
                {
                    let mut winner = row.clone();
                    if union_completed {
                        union_completed_flag(&current, &mut winner);
                    }
                    merged.insert(row_key, winner);
                } else if union_completed {
                    let mut winner = current;
                    union_completed_flag(row, &mut winner);
                    merged.insert(row_key, winner);
                }
            }
        }
    }

    merged.into_values().collect()
}

fn union_completed_flag(from: &Value, to: &mut Value) {
    let done = from
        .get("completed")
        .map(|value| value == &Value::Bool(true) || value.as_i64().unwrap_or(0) != 0)
        .unwrap_or(false);
    if !done {
        return;
    }
    if let Some(object) = to.as_object_mut() {
        object.insert("completed".into(), Value::from(1));
    }
}

/// 墓碑时间不早于行更新时间时，认为该行已删除。
fn filter_tombstones(snapshot: &mut SyncSnapshot, stats: &mut MergeStats) {
    let tombstones: HashMap<(String, String), i64> = snapshot
        .tables
        .sync_tombstone
        .iter()
        .filter_map(|row| {
            let kind = row.get("kind")?.as_str()?.to_string();
            let uid = row.get("uid")?.as_str()?.to_string();
            let at = row.get("deletedAt")?.as_i64()?;
            Some(((kind, uid), at))
        })
        .collect();

    let mut removed = 0;
    removed += retain_alive(&mut snapshot.tables.task, "task", "uid", &tombstones);
    removed += retain_alive(
        &mut snapshot.tables.capture_rule,
        "capture_rule",
        "uid",
        &tombstones,
    );
    removed += retain_alive(
        &mut snapshot.tables.custom_source,
        "custom_source",
        "uid",
        &tombstones,
    );
    removed += retain_alive(
        &mut snapshot.tables.workflow_job,
        "workflow_job",
        "uid",
        &tombstones,
    );
    removed += retain_alive(
        &mut snapshot.tables.dashboard_tab,
        "dashboard_tab",
        "tabId",
        &tombstones,
    );
    removed += retain_alive(
        &mut snapshot.tables.dashboard_card,
        "dashboard_card",
        "cardId",
        &tombstones,
    );
    stats.deleted += removed;

    // 同时过滤已删除父项的子行。被更新恢复的父项仍保留其子行。
    let live_tasks: std::collections::HashSet<_> =
        snapshot.tables.task.iter().filter_map(|row| row.get("uid")?.as_str()).collect();
    snapshot.tables.daily_record.retain(|row| {
        row.get("taskUid").and_then(Value::as_str).map_or(true, |uid| {
            live_tasks.contains(uid) || !tombstones.contains_key(&("task".to_string(), uid.to_string()))
        })
    });
    let live_tabs: std::collections::HashSet<_> =
        snapshot.tables.dashboard_tab.iter().filter_map(|row| row.get("tabId")?.as_str()).collect();
    snapshot.tables.dashboard_card.retain(|row| {
        row.get("tabId").and_then(Value::as_str).map_or(true, |id| {
            live_tabs.contains(id) || !tombstones.contains_key(&("dashboard_tab".to_string(), id.to_string()))
        })
    });
}

/// 清掉超过保留期的墓碑：它们不再参与合并，也没必要继续上传。
fn prune_tombstones(snapshot: &mut SyncSnapshot) {
    let cutoff = chrono::Utc::now().timestamp_millis() - TOMBSTONE_TTL_MS;
    snapshot
        .tables
        .sync_tombstone
        .retain(|row| timestamp_of(row, "deletedAt") >= cutoff);
}

fn retain_alive(
    rows: &mut Vec<Value>,
    kind: &str,
    key_field: &str,
    tombstones: &HashMap<(String, String), i64>,
) -> usize {
    let before = rows.len();
    rows.retain(|row| {
        let Some(key) = row.get(key_field).and_then(Value::as_str) else {
            return true;
        };
        match tombstones.get(&(kind.to_string(), key.to_string())) {
            Some(deleted_at) => timestamp_of(row, "updatedAt") > *deleted_at,
            None => true,
        }
    });
    before - rows.len()
}

fn merge_settings(
    base: &BTreeMap<String, String>,
    local: &BTreeMap<String, String>,
    remote: &BTreeMap<String, String>,
    stats: &mut MergeStats,
) -> BTreeMap<String, String> {
    let mut keys: Vec<&String> = local.keys().chain(remote.keys()).collect();
    keys.sort();
    keys.dedup();

    let mut merged = BTreeMap::new();
    for key in keys {
        let local_value = local.get(key);
        let remote_value = remote.get(key);
        let base_value = base.get(key);
        let chosen = if local_value == remote_value || remote_value.is_none() {
            local_value.cloned()
        } else if local_value == base_value {
            remote_value.cloned()
        } else {
            if remote_value.is_some() && remote_value != base_value {
                stats.conflicts += 1;
            }
            local_value.cloned()
        };
        if let Some(value) = chosen {
            merged.insert(key.clone(), value);
        }
    }
    merged
}

fn incoming_wins_tie(base: Option<&Value>, current: &Value, incoming: &Value, union_completed: bool) -> bool {
    let current_key = row_key_without_local_fields(current, union_completed);
    let incoming_key = row_key_without_local_fields(incoming, union_completed);
    if let Some(base) = base {
        let base_key = row_key_without_local_fields(base, union_completed);
        if current_key == base_key {
            return incoming_key != base_key;
        }
        if incoming_key == base_key {
            return false;
        }
    }
    incoming_key > current_key
}

fn sync_row_key(row: &Value) -> String {
    row_key_without_local_fields(row, false)
}

fn row_key_without_local_fields(row: &Value, ignore_completed: bool) -> String {
    let Some(fields) = row.as_object() else {
        return serde_json::to_string(row).expect("JSON 行序列化不会失败");
    };
    // 完成标记单独取并集，不能改变其余字段的仲裁顺序。
    let portable: BTreeMap<_, _> = fields
        .iter()
        .filter(|(field, _)| field.as_str() != "id" && !(ignore_completed && field.as_str() == "completed"))
        .collect();
    serde_json::to_string(&portable).expect("JSON 行序列化不会失败")
}

fn timestamp_of(row: &Value, field: &str) -> i64 {
    row.get(field).and_then(Value::as_i64).unwrap_or(0)
}

fn key_uid(row: &Value) -> Option<String> {
    row.get("uid")?.as_str().map(str::to_string)
}

fn key_daily_record(row: &Value) -> Option<String> {
    let task_uid = row.get("taskUid")?.as_str()?;
    let date = row.get("date")?.as_str()?;
    Some(format!("{task_uid}|{date}"))
}

fn key_metric(row: &Value) -> Option<String> {
    let source = row.get("sourceType")?.as_str()?;
    // 旧快照没有实例列时落默认账号；不同账号必须独立参与 LWW 仲裁。
    let instance = row.get("instanceId").and_then(Value::as_str).unwrap_or("");
    let date = row.get("date")?.as_str()?;
    let bucket = row.get("bucket")?.as_str()?;
    Some(serde_json::to_string(&(source, instance, date, bucket)).expect("指标键序列化不会失败"))
}

fn key_source_type(row: &Value) -> Option<String> {
    row.get("sourceType")?.as_str().map(str::to_string)
}

fn key_tab_id(row: &Value) -> Option<String> {
    row.get("tabId")?.as_str().map(str::to_string)
}

fn key_card_id(row: &Value) -> Option<String> {
    row.get("cardId")?.as_str().map(str::to_string)
}

fn key_tombstone(row: &Value) -> Option<String> {
    let kind = row.get("kind")?.as_str()?;
    let uid = row.get("uid")?.as_str()?;
    Some(format!("{kind}|{uid}"))
}

fn key_plugin_instance(row: &Value) -> Option<String> {
    let plugin = row.get("pluginId")?.as_str()?;
    let instance = row.get("instanceId").and_then(Value::as_str).unwrap_or("");
    Some(format!("{plugin}|{instance}"))
}

fn key_plugin_credential(row: &Value) -> Option<String> {
    let plugin = row.get("pluginId")?.as_str()?;
    let instance = row.get("instanceId").and_then(Value::as_str).unwrap_or("");
    let slot = row.get("slot")?.as_str()?;
    Some(format!("{plugin}|{instance}|{slot}"))
}

/// 原始条目与查询痕迹共用业务键 `(pluginId, instanceId, date, metricKey)`。
fn key_plugin_raw(row: &Value) -> Option<String> {
    let plugin = row.get("pluginId")?.as_str()?;
    let instance = row.get("instanceId").and_then(Value::as_str).unwrap_or("");
    let date = row.get("date")?.as_str()?;
    let metric = row.get("metricKey")?.as_str()?;
    Some(format!("{plugin}|{instance}|{date}|{metric}"))
}

fn key_plugin_dataset(row: &Value) -> Option<String> {
    let provider = row.get("providerPluginId")?.as_str()?;
    let instance = row
        .get("providerInstanceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let key = row.get("datasetKey")?.as_str()?;
    let record = row.get("recordId")?.as_str()?;
    Some(format!("{provider}|{instance}|{key}|{record}"))
}
