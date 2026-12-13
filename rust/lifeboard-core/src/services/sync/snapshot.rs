//! 快照结构与数据库读写。
//!
//! 快照 = 「按表导出的行 + 白名单设置」。行用 JSON 对象承载，列名即 SQL 列名。

use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params, params_from_iter, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};

use super::{codec, SyncError, SETTINGS_KEYS};
use crate::db::{Db, SCHEMA_VERSION};
use crate::platform::SettingsStore;

/// 快照格式版本。字段结构变化时 +1，旧版本快照会被明确拒绝。
///
/// v4（schema v25）：新增可选范围表（插件实例、非密文凭据与提示、原始条目、
/// 查询痕迹、数据集），旧快照缺这些键时按空表处理。
/// v3（schema v22）：指标行增加 `instanceId` 并扩展主键，缺列按默认实例解析。
/// v2/v1 仍可解码，但随后会被 schema 版本检查拒绝，不会半写入。
pub const FORMAT_VERSION: i64 = 4;
/// 上一版格式：只是缺插件表，落地时按空表处理。
const PREVIOUS_FORMAT_VERSION: i64 = 3;
const LEGACY_INSTANCE_FORMAT_VERSION: i64 = 2;
const LEGACY_FORMAT_VERSION: i64 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncSnapshot {
    pub format: i64,
    pub schema: i64,
    pub device_id: String,
    pub exported_at: i64,
    #[serde(default)]
    pub tables: SyncTables,
    #[serde(default)]
    pub settings: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncTables {
    #[serde(default)]
    pub task: Vec<Value>,
    #[serde(default)]
    pub capture_rule: Vec<Value>,
    #[serde(default)]
    pub custom_source: Vec<Value>,
    #[serde(default)]
    pub daily_record: Vec<Value>,
    #[serde(default)]
    pub metric: Vec<Value>,
    #[serde(default)]
    pub metric_meta: Vec<Value>,
    #[serde(default)]
    pub dashboard_tab: Vec<Value>,
    #[serde(default)]
    pub dashboard_card: Vec<Value>,
    /// 任务编排定义参与多设备同步；运行记录只在本机。
    #[serde(default)]
    pub workflow_job: Vec<Value>,
    #[serde(default)]
    pub sync_tombstone: Vec<Value>,
    // ---- 以下表按本机范围开关导出，关闭时为空 ----
    /// 插件账号实例（含软删除标记，删除可跨端生效）。
    #[serde(default)]
    pub plugin_instance: Vec<Value>,
    /// 仅非密文凭据（`secret = 0`）。密文由本机密钥加密，搬走也解不开。
    #[serde(default)]
    pub plugin_credential: Vec<Value>,
    /// 「需重登」提示：密文凭据只同步槽名，不搬密文。
    #[serde(default)]
    pub plugin_credential_hint: Vec<Value>,
    /// 插件原始条目。导出剔除自增 `id`，导入按业务键先删后插。
    #[serde(default)]
    pub plugin_raw_record: Vec<Value>,
    #[serde(default)]
    pub plugin_metric_query: Vec<Value>,
    /// 数据集内容镜像（不含 consumer 游标 `plugin_dataset_state`）。
    #[serde(default)]
    pub plugin_dataset: Vec<Value>,
    /// 数据集组版本，可表达清空；不含本机 cursor/lastSeq。
    #[serde(default)]
    pub plugin_dataset_state: Vec<Value>,
}

/// 落地统计，用于日志与设置页展示。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ApplyStats {
    pub rows: usize,
}

/// 快照 → gzip 字节。
pub fn encode_snapshot(snapshot: &SyncSnapshot) -> Result<Vec<u8>, SyncError> {
    codec::gzip(&serde_json::to_vec(snapshot)?)
}

/// gzip 字节 → 快照。
pub fn decode_snapshot(bytes: &[u8]) -> Result<SyncSnapshot, SyncError> {
    let raw = codec::gunzip(bytes)?;
    let mut snapshot: SyncSnapshot = serde_json::from_slice(&raw)?;
    match snapshot.format {
        FORMAT_VERSION => {}
        PREVIOUS_FORMAT_VERSION | LEGACY_INSTANCE_FORMAT_VERSION => {
            // v3/v2 → v4 只增加表与列，缺的部分由 `serde(default)` 与表列默认值补齐。
            snapshot.format = FORMAT_VERSION;
        }
        LEGACY_FORMAT_VERSION => {
            super::source_keys::make_portable(&mut snapshot.tables);
            snapshot.format = FORMAT_VERSION;
        }
        version => return Err(SyncError::UnsupportedFormat(version)),
    }
    Ok(snapshot)
}

/// 导出本地快照；`settings` 未装配时设置段为空。
pub fn export_snapshot(
    db: &Db,
    device_id: &str,
    settings: Option<&dyn SettingsStore>,
) -> Result<SyncSnapshot, SyncError> {
    db.with_writer(|conn| export_with(conn, device_id, settings).map_err(|error| error.to_string()))
        .map_err(SyncError::Db)
}

pub(super) fn export_with(
    conn: &rusqlite::Connection,
    device_id: &str,
    settings: Option<&dyn SettingsStore>,
) -> Result<SyncSnapshot, SyncError> {
    let scopes = super::scopes::read(settings);
    let mut tables = SyncTables::default();

    if scopes.core {
        export_core(conn, &mut tables)?;
    }
    if scopes.plugin_config {
        export_plugin_config(conn, &mut tables)?;
    }
    if scopes.plugin_data {
        tables.plugin_raw_record = read_rows_as_values(
            conn,
            "SELECT pluginId, instanceId, date, metricKey, timestamp, value, detail, seq \
             FROM plugin_raw_record",
        )?;
        tables.plugin_metric_query = read_rows_as_values(
            conn,
            "SELECT q.pluginId, q.instanceId, q.date, q.metricKey, \
                    COALESCE((SELECT MAX(m.updatedAt) FROM metric m \
                      WHERE m.sourceType = 'PLUGIN_' || q.pluginId || ':' || q.metricKey \
                        AND m.instanceId = q.instanceId AND m.date = q.date), \
                      (SELECT MAX(r.timestamp) FROM plugin_raw_record r \
                       WHERE r.pluginId = q.pluginId AND r.instanceId = q.instanceId \
                         AND r.date = q.date AND r.metricKey = q.metricKey), 0) AS updatedAt \
             FROM plugin_metric_query q",
        )?;
    }
    if scopes.plugin_datasets {
        // 只导出内容；`seq` 与游标是本机语义，导入时重新编号
        tables.plugin_dataset = read_rows_as_values(
            conn,
            "SELECT providerPluginId, providerInstanceId, datasetKey, schemaVersion, \
                    recordId, timestamp, payload, bytes, createdAt, updatedAt \
             FROM plugin_dataset",
        )?;
        tables.plugin_dataset_state = read_rows_as_values(
            conn,
            "SELECT providerPluginId, providerInstanceId, datasetKey, schemaVersion, updatedAt \
             FROM plugin_dataset_state s \
             WHERE s.updatedAt <> 0 OR EXISTS (SELECT 1 FROM plugin_dataset d \
               WHERE d.providerPluginId = s.providerPluginId AND d.providerInstanceId = s.providerInstanceId \
                 AND d.datasetKey = s.datasetKey)",
        )?;
    }

    let mut settings_map = BTreeMap::new();
    if let Some(store) = settings.filter(|_| scopes.core) {
        for key in SETTINGS_KEYS {
            if store.contains(key) {
                settings_map.insert((*key).to_string(), store.get(key));
            }
        }
        // 沉浸页地址配置：键里带 pluginId，无法穷举，按它自带的索引枚举
        for (key, value) in crate::services::surface_config::synced_entries(store) {
            settings_map.insert(key, value);
        }
        for tab in &tables.dashboard_tab {
            let Some(id) = tab.get("tabId").and_then(Value::as_str) else { continue };
            for prefix in [super::PANEL_GRID_PREFIX, super::PANEL_GRID_MODE_PREFIX] {
                let key = format!("{prefix}{id}");
                if store.contains(&key) {
                    settings_map.insert(key.clone(), store.get(&key));
                }
            }
        }
    }

    Ok(SyncSnapshot {
        format: FORMAT_VERSION,
        schema: SCHEMA_VERSION,
        device_id: device_id.to_string(),
        exported_at: chrono::Utc::now().timestamp_millis(),
        tables,
        settings: settings_map,
    })
}

/// 核心数据：任务、规则、自建源、打卡记录、指标、面板与工作流。
fn export_core(conn: &rusqlite::Connection, tables: &mut SyncTables) -> Result<(), SyncError> {
    // 自增表先补 uid：任务要引用规则的 uid，所以规则/自建源必须先处理。
    tables.custom_source = ensure_uid_rows(conn, "custom_source")?;
    tables.capture_rule = ensure_uid_rows(conn, "capture_rule")?;

    let rule_uid_by_local: HashMap<i64, String> = tables
        .capture_rule
        .iter()
        .filter_map(|row| {
            let id = row.get("id")?.as_i64()?;
            let uid = row.get("uid")?.as_str()?.to_string();
            Some((id, uid))
        })
        .collect();

    let task_rows = read_rows(conn, "SELECT * FROM task")?;
    let mut tasks = Vec::with_capacity(task_rows.len());
    for mut row in task_rows {
        let local_id = row.get("id").and_then(Value::as_i64).unwrap_or(0);
        let uid = ensure_uid(conn, "task", local_id)?;
        let rule_local = row.remove("ruleId").and_then(|value| value.as_i64()).unwrap_or(0);
        let rule_uid = rule_uid_by_local.get(&rule_local).cloned().unwrap_or_default();
        row.insert("ruleUid".into(), json!(rule_uid));
        row.insert("uid".into(), json!(uid));
        tasks.push(Value::Object(row));
    }
    tables.task = tasks;

    let task_uid_by_local: HashMap<i64, String> = tables
        .task
        .iter()
        .filter_map(|row| {
            let object = row.as_object()?;
            let id = object.get("id")?.as_i64()?;
            let uid = object.get("uid")?.as_str()?.to_string();
            Some((id, uid))
        })
        .collect();

    let mut records = Vec::new();
    for mut row in read_rows(conn, "SELECT * FROM daily_record")? {
        let task_local = row.remove("taskId").and_then(|value| value.as_i64()).unwrap_or(0);
        let Some(task_uid) = task_uid_by_local.get(&task_local) else {
            // 任务已被删除留下的孤儿记录：没有 uid 可对齐，不参与同步
            continue;
        };
        row.insert("taskUid".into(), json!(task_uid));
        records.push(Value::Object(row));
    }
    tables.daily_record = records;

    tables.metric = read_rows_as_values(conn, "SELECT * FROM metric")?;
    tables.metric_meta = read_rows_as_values(conn, "SELECT * FROM metric_meta")?;
    tables.dashboard_tab = read_rows_as_values(conn, "SELECT * FROM dashboard_tab")?;
    tables.dashboard_card = read_rows_as_values(conn, "SELECT * FROM dashboard_card")?;
    tables.workflow_job = ensure_uid_rows(conn, "workflow_job")?;
    super::workflow_refs::export(&mut tables.workflow_job);
    tables.sync_tombstone = read_rows_as_values(conn, "SELECT * FROM sync_tombstone")?;
    super::source_keys::make_portable(tables);
    Ok(())
}

/// 插件配置：账号实例、非密文凭据、「需重登」提示。
///
/// 密文凭据只导出槽名（合成为提示行），不导出密文：密文由本机密钥加密，
/// 搬到另一台设备必然解不开，同步过去只会制造一个「看起来有、实际用不了」的坑。
fn export_plugin_config(
    conn: &rusqlite::Connection,
    tables: &mut SyncTables,
) -> Result<(), SyncError> {
    tables.plugin_instance = read_rows_as_values(
        conn,
        "SELECT pluginId, instanceId, label, createdAt, updatedAt, deletedAt FROM plugin_instance",
    )?;
    tables.plugin_credential = read_rows_as_values(
        conn,
        "SELECT pluginId, instanceId, slot, cipherText, updatedAt, secret \
         FROM plugin_credential WHERE secret = 0",
    )?;

    let mut hints: BTreeMap<String, Value> = BTreeMap::new();
    for row in read_rows_as_values(
        conn,
        "SELECT pluginId, instanceId, slot, updatedAt FROM plugin_credential_hint",
    )? {
        hints.insert(hint_key(&row), row);
    }
    for row in read_rows_as_values(
        conn,
        "SELECT pluginId, instanceId, slot, updatedAt \
         FROM plugin_credential WHERE secret <> 0",
    )? {
        hints.entry(hint_key(&row)).or_insert(row);
    }
    tables.plugin_credential_hint = hints.into_values().collect();
    Ok(())
}

fn hint_key(row: &Value) -> String {
    format!(
        "{}|{}|{}",
        row.get("pluginId").and_then(Value::as_str).unwrap_or_default(),
        row.get("instanceId").and_then(Value::as_str).unwrap_or_default(),
        row.get("slot").and_then(Value::as_str).unwrap_or_default()
    )
}

/// 把合并结果写回本地：单事务，失败整体回滚。
pub fn apply_snapshot(db: &Db, snapshot: &SyncSnapshot) -> Result<ApplyStats, SyncError> {
    validate_snapshot(snapshot)?;
    db.with_writer(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let stats = apply_with(&tx, &snapshot).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(stats)
    })
    .map_err(SyncError::Db)
}

/// 用快照整体替换本地的可同步数据（恢复备份用）。
///
/// 与 [`apply_snapshot`] 的「合并式落地」不同：这里按本机范围先清空对应表，
/// 再按快照重建，语义上等于「回到备份那一刻」。
/// **未启用范围的表一律不动**：否则恢复一次核心数据会顺手清掉插件采集数据。
pub fn replace_snapshot(
    db: &Db,
    snapshot: &SyncSnapshot,
    scopes: super::SyncScopes,
) -> Result<ApplyStats, SyncError> {
    validate_snapshot(snapshot)?;
    let mut snapshot = snapshot.clone();
    super::scopes::strip(&mut snapshot, scopes);
    db.with_writer(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        if scopes.core {
            // 存在外键：dashboard_card → dashboard_tab，先删子表
            for table in [
                "dashboard_card",
                "dashboard_tab",
                "daily_record",
                "task",
                "capture_rule",
                "custom_source",
                "metric",
                "metric_meta",
                "workflow_job",
                "sync_tombstone",
            ] {
                tx.execute(&format!("DELETE FROM `{table}`"), [])
                    .map_err(|error| error.to_string())?;
            }
            tx.execute("DELETE FROM sync_uid", [])
                .map_err(|error| error.to_string())?;
        }
        if scopes.plugin_config {
            tx.execute("DELETE FROM plugin_instance", [])
                .map_err(|error| error.to_string())?;
            // 只清可同步的非密文凭据，本机密文凭据保持原样
            tx.execute("DELETE FROM plugin_credential WHERE secret = 0", [])
                .map_err(|error| error.to_string())?;
            tx.execute("DELETE FROM plugin_credential_hint", [])
                .map_err(|error| error.to_string())?;
        }
        if scopes.plugin_data {
            tx.execute("DELETE FROM plugin_raw_record", [])
                .map_err(|error| error.to_string())?;
            tx.execute("DELETE FROM plugin_metric_query", [])
                .map_err(|error| error.to_string())?;
        }
        if scopes.plugin_datasets {
            tx.execute("DELETE FROM plugin_dataset", [])
                .map_err(|error| error.to_string())?;
            // 消费方的游标独立于备份，恢复内容也必须从本机 lastSeq 之后编号。
            // 缺组只留本地水位，不能把它导出为主动清空其他设备的指令。
            tx.execute("UPDATE plugin_dataset_state SET cursor = '', updatedAt = 0", [])
                .map_err(|error| error.to_string())?;
        }
        let stats = apply_with(&tx, &snapshot).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(stats)
    })
    .map_err(SyncError::Db)
}

pub(super) fn validate_snapshot(snapshot: &SyncSnapshot) -> Result<(), SyncError> {
    if snapshot.format != FORMAT_VERSION {
        return Err(SyncError::UnsupportedFormat(snapshot.format));
    }
    if snapshot.schema > SCHEMA_VERSION {
        return Err(SyncError::SchemaTooNew {
            local: SCHEMA_VERSION,
            remote: snapshot.schema,
        });
    }
    if snapshot.schema < SCHEMA_VERSION {
        return Err(SyncError::SchemaTooOld {
            local: SCHEMA_VERSION,
            remote: snapshot.schema,
        });
    }
    Ok(())
}

pub(super) fn apply_with(tx: &Transaction<'_>, snapshot: &SyncSnapshot) -> Result<ApplyStats, SyncError> {
    let mut rows = 0;
    super::deletion::apply_deletions(tx, &snapshot.tables.sync_tombstone)?;

    // 顺序有依赖：先落地自建源并取得本地 ID，再还原数据源引用与其他关联。
    for row in &snapshot.tables.custom_source {
        upsert_uid_row(tx, "custom_source", "custom_source", row)?;
        rows += 1;
    }
    let mut tables = snapshot.tables.clone();
    super::workflow_refs::make_portable(&mut tables.workflow_job);
    super::source_keys::bind_to_local(tx, &mut tables)?;
    for row in &tables.capture_rule {
        upsert_uid_row(tx, "capture_rule", "capture_rule", row)?;
        rows += 1;
    }
    for row in &tables.task {
        let object = as_object(row)?;
        let rule_uid = object
            .get("ruleUid")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let rule_id = if rule_uid.is_empty() {
            0
        } else {
            lookup_local_id(tx, "capture_rule", &rule_uid)?.unwrap_or(0)
        };
        let mut copy = object.clone();
        copy.remove("ruleUid");
        copy.insert("ruleId".into(), json!(rule_id));
        upsert_uid_row(tx, "task", "task", &Value::Object(copy))?;
        rows += 1;
    }
    for row in &tables.daily_record {
        let object = as_object(row)?;
        let task_uid = object
            .get("taskUid")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let Some(task_id) = lookup_local_id(tx, "task", task_uid)? else {
            continue;
        };
        let mut copy = object.clone();
        copy.remove("taskUid");
        copy.insert("taskId".into(), json!(task_id));
        write_row(tx, "daily_record", &copy, None, false)?;
        rows += 1;
    }
    // 连击按最终记录重建，关联恢复后的本地任务 ID，并清理旧 ID 下的孤儿状态。
    super::streaks::rebuild(tx)?;
    for row in &tables.dashboard_tab {
        write_row(tx, "dashboard_tab", as_object(row)?, None, false)?;
        rows += 1;
    }
    for row in &tables.dashboard_card {
        write_row(tx, "dashboard_card", as_object(row)?, None, false)?;
        rows += 1;
    }
    for row in &tables.metric {
        write_row(tx, "metric", as_object(row)?, None, false)?;
        rows += 1;
    }
    for row in &tables.metric_meta {
        write_row(tx, "metric_meta", as_object(row)?, None, false)?;
        rows += 1;
    }
    for row in &tables.workflow_job {
        upsert_uid_row(tx, "workflow_job", "workflow_job", row)?;
        rows += 1;
    }
    super::workflow_refs::bind(tx, &tables.workflow_job)?;
    for row in &tables.sync_tombstone {
        write_row(tx, "sync_tombstone", as_object(row)?, None, false)?;
        rows += 1;
    }
    // 插件配置：实例先落地，凭据与提示随后（提示依赖「该槽位是否已有凭据」）
    for row in &tables.plugin_instance {
        write_row(tx, "plugin_instance", as_object(row)?, None, false)?;
        rows += 1;
    }
    for row in &tables.plugin_credential {
        let mut copy = as_object(row)?.clone();
        // 只接受非密文凭据进入这条通道
        copy.insert("secret".into(), json!(0));
        write_row(tx, "plugin_credential", &copy, None, false)?;
        rows += 1;
    }
    for row in &tables.plugin_credential_hint {
        if apply_credential_hint(tx, row)? {
            rows += 1;
        }
    }
    rows += super::raw_records::apply(tx, &tables)?;
    rows += super::dataset_mirrors::apply(tx, &tables)?;

    // 墓碑只用于传播删除，过了保留期就没有意义；这里顺手清理本地的旧墓碑，
    // 避免它们永久占位并参与每一轮导出。
    let cutoff = chrono::Utc::now().timestamp_millis() - super::merge::TOMBSTONE_TTL_MS;
    tx.execute(
        "DELETE FROM sync_tombstone WHERE deletedAt < ?",
        params![cutoff],
    )?;

    Ok(ApplyStats { rows })
}

/// 「需重登」提示：仅当本机确实没有该槽位凭据时写入。
///
/// 用户在本机重新登录后凭据行出现，后续再同步进来同一条提示会被忽略，
/// 因此提示不会因为对端一直存在密文凭据而反复复活。
fn apply_credential_hint(tx: &Transaction<'_>, row: &Value) -> Result<bool, SyncError> {
    let object = as_object(row)?;
    let plugin_id = object.get("pluginId").and_then(Value::as_str).unwrap_or_default();
    let instance_id = object.get("instanceId").and_then(Value::as_str).unwrap_or_default();
    let slot = object.get("slot").and_then(Value::as_str).unwrap_or_default();
    if plugin_id.is_empty() || slot.is_empty() {
        return Ok(false);
    }
    let exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM plugin_credential \
             WHERE pluginId = ? AND instanceId = ? AND slot = ?",
            params![plugin_id, instance_id, slot],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_some() {
        return Ok(false);
    }
    write_row(tx, "plugin_credential_hint", object, None, false)?;
    Ok(true)
}

/// 数据集内容镜像：内容未变不分配新 `seq`；新增/变更按本机 `lastSeq` 续号，
/// 这样 consumer 手里的游标不需要被改写就能读到新记录。
pub(super) fn apply_dataset_record(tx: &Transaction<'_>, row: &Value) -> Result<bool, SyncError> {
    let object = as_object(row)?;
    let provider = object
        .get("providerPluginId")
        .and_then(Value::as_str)
        .ok_or(SyncError::MissingKey("providerPluginId"))?;
    let instance = object
        .get("providerInstanceId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let key = object
        .get("datasetKey")
        .and_then(Value::as_str)
        .ok_or(SyncError::MissingKey("datasetKey"))?;
    let record_id = object
        .get("recordId")
        .and_then(Value::as_str)
        .ok_or(SyncError::MissingKey("recordId"))?;
    let schema_version = object.get("schemaVersion").and_then(Value::as_i64).unwrap_or(0);
    let timestamp = object.get("timestamp").and_then(Value::as_i64).unwrap_or(0);
    let payload = object.get("payload").and_then(Value::as_str).unwrap_or_default();
    let bytes = object
        .get("bytes")
        .and_then(Value::as_i64)
        .unwrap_or(payload.len() as i64);
    let created_at = object.get("createdAt").and_then(Value::as_i64).unwrap_or(0);
    let updated_at = object.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);

    let existing: Option<(String, i64, i64)> = tx
        .query_row(
            "SELECT payload, schemaVersion, timestamp FROM plugin_dataset \
             WHERE providerPluginId = ? AND providerInstanceId = ? \
               AND datasetKey = ? AND recordId = ?",
            params![provider, instance, key, record_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    if let Some((current, current_schema, current_timestamp)) = &existing {
        if current == payload && *current_schema == schema_version && *current_timestamp == timestamp {
            return Ok(false);
        }
    }

    let last_seq: Option<i64> = tx
        .query_row(
            "SELECT lastSeq FROM plugin_dataset_state \
             WHERE providerPluginId = ? AND providerInstanceId = ? AND datasetKey = ?",
            params![provider, instance, key],
            |row| row.get(0),
        )
        .optional()?;
    let base = match last_seq {
        Some(value) => value,
        None => tx
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM plugin_dataset \
                 WHERE providerPluginId = ? AND providerInstanceId = ? AND datasetKey = ?",
                params![provider, instance, key],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0),
    };
    let seq = base + 1;
    let created = if existing.is_some() {
        tx.query_row(
            "SELECT createdAt FROM plugin_dataset \
             WHERE providerPluginId = ? AND providerInstanceId = ? \
               AND datasetKey = ? AND recordId = ?",
            params![provider, instance, key, record_id],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(created_at)
    } else {
        created_at
    };
    tx.execute(
        "INSERT OR REPLACE INTO plugin_dataset(\
            providerPluginId, providerInstanceId, datasetKey, schemaVersion, seq, \
            recordId, timestamp, payload, bytes, createdAt, updatedAt\
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            provider,
            instance,
            key,
            schema_version,
            seq,
            record_id,
            timestamp,
            payload,
            bytes,
            created,
            updated_at
        ],
    )?;
    // consumer 游标保持本机值：只推进 lastSeq，让新记录可被增量读到
    let cursor: String = tx
        .query_row(
            "SELECT cursor FROM plugin_dataset_state \
             WHERE providerPluginId = ? AND providerInstanceId = ? AND datasetKey = ?",
            params![provider, instance, key],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or_default();
    tx.execute(
        "INSERT OR REPLACE INTO plugin_dataset_state(\
            providerPluginId, providerInstanceId, datasetKey, \
            schemaVersion, cursor, lastSeq, updatedAt\
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![provider, instance, key, schema_version, cursor, seq, updated_at],
    )?;
    Ok(true)
}

/// 按 uid 覆盖或插入一行；新行落地后补 `sync_uid` 映射。
fn upsert_uid_row(
    tx: &Transaction<'_>,
    kind: &str,
    table: &str,
    row: &Value,
) -> Result<(), SyncError> {
    let object = as_object(row)?;
    let uid = object
        .get("uid")
        .and_then(Value::as_str)
        .ok_or(SyncError::MissingKey("uid"))?
        .to_string();
    match lookup_local_id(tx, kind, &uid)? {
        Some(local_id) => write_row(tx, table, object, Some(local_id), true)?,
        None => {
            write_row(tx, table, object, None, true)?;
            let local_id = tx.last_insert_rowid();
            tx.execute(
                "INSERT OR REPLACE INTO sync_uid(kind,localId,uid) VALUES (?,?,?)",
                params![kind, local_id, uid],
            )?;
        }
    }
    Ok(())
}

pub(super) fn lookup_local_id(
    tx: &Transaction<'_>,
    kind: &str,
    uid: &str,
) -> Result<Option<i64>, SyncError> {
    Ok(tx
        .query_row(
            "SELECT localId FROM sync_uid WHERE kind = ? AND uid = ?",
            params![kind, uid],
            |row| row.get::<_, i64>(0),
        )
        .optional()?)
}

/// 动态拼一条 `INSERT OR REPLACE`。`skip_meta` 用于忽略同步专用的附加字段。
pub(super) fn write_row(
    tx: &Transaction<'_>,
    table: &str,
    row: &Map<String, Value>,
    id: Option<i64>,
    skip_meta: bool,
) -> Result<(), SyncError> {
    let mut columns: Vec<String> = Vec::new();
    let mut values: Vec<SqlValue> = Vec::new();
    if let Some(id) = id {
        columns.push("id".to_string());
        values.push(SqlValue::Integer(id));
    }
    for (key, value) in row {
        if key == "id" {
            continue;
        }
        if skip_meta && (key == "uid" || key == "ruleUid" || key == "taskUid") {
            continue;
        }
        columns.push(format!("`{key}`"));
        values.push(json_to_sql(value));
    }
    let placeholders = std::iter::repeat("?").take(columns.len()).collect::<Vec<_>>().join(",");
    let column_list = columns.join(",");
    let sql = if table == "dashboard_tab" {
        // REPLACE 会触发页签的 ON DELETE CASCADE，误删未包含在本次快照的本地卡片。
        format!("INSERT INTO dashboard_tab ({column_list}) VALUES ({placeholders})
                 ON CONFLICT(tabId) DO UPDATE SET name = excluded.name, `order` = excluded.`order`,
                     isBuiltin = excluded.isBuiltin, enabled = excluded.enabled, updatedAt = excluded.updatedAt")
    } else {
        format!("INSERT OR REPLACE INTO `{table}` ({column_list}) VALUES ({placeholders})")
    };
    tx.execute(&sql, params_from_iter(values.iter()))?;
    Ok(())
}

pub(super) fn as_object(row: &Value) -> Result<&Map<String, Value>, SyncError> {
    row.as_object().ok_or(SyncError::MissingKey("row"))
}

/// 为一张自增表的所有行补齐 uid，返回带 `uid` 字段的行。
fn ensure_uid_rows(conn: &rusqlite::Connection, table: &str) -> Result<Vec<Value>, SyncError> {
    let rows = read_rows(conn, &format!("SELECT * FROM `{table}`"))?;
    let mut out = Vec::with_capacity(rows.len());
    for mut row in rows {
        let local_id = row.get("id").and_then(Value::as_i64).unwrap_or(0);
        let uid = ensure_uid(conn, table, local_id)?;
        row.insert("uid".into(), json!(uid));
        out.push(Value::Object(row));
    }
    Ok(out)
}

fn ensure_uid(conn: &rusqlite::Connection, kind: &str, local_id: i64) -> Result<String, SyncError> {
    if let Some(uid) = conn
        .query_row(
            "SELECT uid FROM sync_uid WHERE kind = ? AND localId = ?",
            params![kind, local_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(uid);
    }
    let uid = new_uid();
    conn.execute(
        "INSERT OR REPLACE INTO sync_uid(kind,localId,uid) VALUES (?,?,?)",
        params![kind, local_id, uid],
    )?;
    Ok(uid)
}

fn new_uid() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn read_rows(conn: &rusqlite::Connection, sql: &str) -> Result<Vec<Map<String, Value>>, SyncError> {
    let columns: Vec<String> = {
        let statement = conn.prepare(sql)?;
        statement
            .column_names()
            .iter()
            .map(|name| (*name).to_string())
            .collect()
    };
    let mut statement = conn.prepare(sql)?;
    let mut rows = statement.query([])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let mut object = Map::new();
        for (index, name) in columns.iter().enumerate() {
            object.insert(name.clone(), sql_to_json(row.get_ref(index)?));
        }
        out.push(object);
    }
    Ok(out)
}

fn read_rows_as_values(conn: &rusqlite::Connection, sql: &str) -> Result<Vec<Value>, SyncError> {
    Ok(read_rows(conn, sql)?
        .into_iter()
        .map(Value::Object)
        .collect())
}

fn sql_to_json(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(number) => json!(number),
        ValueRef::Real(number) => json!(number),
        ValueRef::Text(text) => json!(String::from_utf8_lossy(text).to_string()),
        ValueRef::Blob(bytes) => json!(String::from_utf8_lossy(bytes).to_string()),
    }
}

fn json_to_sql(value: &Value) -> SqlValue {
    match value {
        Value::Null => SqlValue::Null,
        Value::Bool(flag) => SqlValue::Integer(i64::from(*flag)),
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                SqlValue::Integer(integer)
            } else {
                SqlValue::Real(number.as_f64().unwrap_or_default())
            }
        }
        Value::String(text) => SqlValue::Text(text.clone()),
        other => SqlValue::Text(other.to_string()),
    }
}

/// 把合并后的设置写回平台存储；只写白名单键。
///
/// 空串也要写：它表示「用户把这一项清空了」，跳过会让清空动作无法跨端生效。
pub fn apply_settings(store: &dyn SettingsStore, settings: &BTreeMap<String, String>) {
    let surface_prefix = crate::services::surface_config::PREFIX;
    for (key, value) in settings {
        if SETTINGS_KEYS.contains(&key.as_str())
                || key.starts_with(super::PANEL_GRID_PREFIX)
                || key.starts_with(super::PANEL_GRID_MODE_PREFIX)
                || key.starts_with(surface_prefix) {
            store.put(key, value);
        }
    }
    // 索引随同步往返，但合并后可能与实际条目不一致（两台设备各配了不同插件）；
    // 落盘后按本次真正写入的条目重建，保证下次导出不漏。
    let mut ids: Vec<String> = settings
        .keys()
        .filter(|key| key.as_str() != crate::services::surface_config::INDEX_KEY)
        .filter_map(|key| key.strip_prefix(surface_prefix))
        .map(str::to_string)
        .collect();
    ids.sort();
    ids.dedup();
    if !ids.is_empty() {
        store.put(crate::services::surface_config::INDEX_KEY, &ids.join(","));
    }
}
