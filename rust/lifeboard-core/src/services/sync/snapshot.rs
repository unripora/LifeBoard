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
/// v3（schema v22）：行里多出 `instanceId`。只加列、不改键，因此 v2 仍可解码，
/// 但随后会被 schema 版本检查拒绝（v21 快照不能写进 v22 库），不会半写入。
pub const FORMAT_VERSION: i64 = 3;
/// 上一版格式：只是缺 `instanceId` 列，落地时由列默认值补成默认实例。
const PREVIOUS_FORMAT_VERSION: i64 = 2;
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
    #[serde(default)]
    pub sync_tombstone: Vec<Value>,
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
        PREVIOUS_FORMAT_VERSION => {
            // v2 → v3 只增加列，没有键需要转换；缺的列由表上的 DEFAULT '' 补齐。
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
    let mut tables = SyncTables::default();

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
    tables.sync_tombstone = read_rows_as_values(conn, "SELECT * FROM sync_tombstone")?;
    super::source_keys::make_portable(&mut tables);

    let mut settings_map = BTreeMap::new();
    if let Some(store) = settings {
        for key in SETTINGS_KEYS {
            if store.contains(key) {
                settings_map.insert((*key).to_string(), store.get(key));
            }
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

/// 把合并结果写回本地：单事务，失败整体回滚。
pub fn apply_snapshot(db: &Db, snapshot: &SyncSnapshot) -> Result<ApplyStats, SyncError> {
    validate_snapshot(snapshot)?;
    db.with_writer(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let stats = apply_with(&tx, snapshot).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(stats)
    })
    .map_err(SyncError::Db)
}

/// 用快照整体替换本地的可同步数据（恢复备份用）。
///
/// 与 [`apply_snapshot`] 的「合并式落地」不同：这里先清空 9 张同步表与 `sync_uid`
/// 映射，再按快照重建，语义上等于「回到备份那一刻」。
/// 未参与同步的表（插件原始记录、凭据、日志）不受影响。
pub fn replace_snapshot(db: &Db, snapshot: &SyncSnapshot) -> Result<ApplyStats, SyncError> {
    validate_snapshot(snapshot)?;
    db.with_writer(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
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
            "sync_tombstone",
        ] {
            tx.execute(&format!("DELETE FROM `{table}`"), [])
                .map_err(|error| error.to_string())?;
        }
        tx.execute("DELETE FROM sync_uid", [])
            .map_err(|error| error.to_string())?;
        let stats = apply_with(&tx, snapshot).map_err(|error| error.to_string())?;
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
    for row in &tables.sync_tombstone {
        write_row(tx, "sync_tombstone", as_object(row)?, None, false)?;
        rows += 1;
    }

    // 墓碑只用于传播删除，过了保留期就没有意义；这里顺手清理本地的旧墓碑，
    // 避免它们永久占位并参与每一轮导出。
    let cutoff = chrono::Utc::now().timestamp_millis() - super::merge::TOMBSTONE_TTL_MS;
    tx.execute(
        "DELETE FROM sync_tombstone WHERE deletedAt < ?",
        params![cutoff],
    )?;

    Ok(ApplyStats { rows })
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
fn write_row(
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

fn as_object(row: &Value) -> Result<&Map<String, Value>, SyncError> {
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
    for (key, value) in settings {
        if SETTINGS_KEYS.contains(&key.as_str())
                || key.starts_with(super::PANEL_GRID_PREFIX)
                || key.starts_with(super::PANEL_GRID_MODE_PREFIX) {
            store.put(key, value);
        }
    }
}
