//! 同步引擎单元测试：合并规则与「导出 → 落地」往返。
//!
//! 这一层不发网络请求，所有用例都能在进程内跑完。

use super::*;
use crate::db::{Db, SCHEMA_VERSION};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) fn empty_snapshot(device: &str) -> SyncSnapshot {
    SyncSnapshot {
        format: FORMAT_VERSION,
        schema: SCHEMA_VERSION,
        device_id: device.to_string(),
        exported_at: 0,
        tables: SyncTables::default(),
        settings: BTreeMap::new(),
    }
}

pub(super) fn task_row(uid: &str, title: &str, updated_at: i64) -> Value {
    json!({ "id": 1, "uid": uid, "title": title, "updatedAt": updated_at })
}

#[test]
fn 行级合并取更新时间较新的一方并统计冲突() {
    let mut base = empty_snapshot("base");
    base.tables.task = vec![task_row("u1", "原始", 10)];
    let mut local = empty_snapshot("local");
    local.tables.task = vec![task_row("u1", "本地改", 20)];
    let mut remote = empty_snapshot("remote");
    remote.tables.task = vec![task_row("u1", "远端改", 30)];

    let (merged, stats) = merge_snapshots(&base, &local, &[remote]).unwrap();
    assert_eq!(merged.tables.task.len(), 1);
    assert_eq!(merged.tables.task[0]["title"], "远端改");
    assert_eq!(stats.conflicts, 1, "双端都改过，应计一次冲突");
}

#[test]
fn 远端更旧时不覆盖本地() {
    let base = empty_snapshot("base");
    let mut local = empty_snapshot("local");
    local.tables.task = vec![task_row("u1", "本地新", 30)];
    let mut remote = empty_snapshot("remote");
    remote.tables.task = vec![task_row("u1", "远端旧", 10)];

    let (merged, stats) = merge_snapshots(&base, &local, &[remote]).unwrap();
    assert_eq!(merged.tables.task[0]["title"], "本地新");
    assert_eq!(stats.conflicts, 0);
}

#[test]
fn 打卡完成状态取并集() {
    let base = empty_snapshot("base");
    let mut local = empty_snapshot("local");
    local.tables.daily_record = vec![json!({
        "taskUid": "u1", "date": "2026-12-01", "completed": 0, "value": 0, "updatedAt": 30
    })];
    let mut remote = empty_snapshot("remote");
    remote.tables.daily_record = vec![json!({
        "taskUid": "u1", "date": "2026-12-01", "completed": 1, "value": 1, "updatedAt": 20
    })];

    let (merged, _) = merge_snapshots(&base, &local, &[remote]).unwrap();
    let row = &merged.tables.daily_record[0];
    assert_eq!(row["completed"], 1, "任一端打卡成功，合并后应为已完成");
    assert_eq!(row["value"], 0, "数值仍取更新时间较新的本地行");
}

#[test]
fn 墓碑阻止已删任务复活() {
    let base = empty_snapshot("base");
    let mut local = empty_snapshot("local");
    local.tables.task = vec![task_row("u1", "还在", 10)];
    let mut remote = empty_snapshot("remote");
    remote.tables.sync_tombstone = vec![json!({
        "kind": "task", "uid": "u1", "deletedAt": 20
    })];

    let (merged, stats) = merge_snapshots(&base, &local, &[remote]).unwrap();
    assert!(merged.tables.task.is_empty(), "墓碑晚于更新时间，任务应被剔除");
    assert_eq!(stats.deleted, 1);
}

#[test]
fn 墓碑早于更新时间时不删行() {
    let base = empty_snapshot("base");
    let mut local = empty_snapshot("local");
    local.tables.task = vec![task_row("u1", "后来改过", 30)];
    let mut remote = empty_snapshot("remote");
    remote.tables.sync_tombstone = vec![json!({
        "kind": "task", "uid": "u1", "deletedAt": 20
    })];

    let (merged, _) = merge_snapshots(&base, &local, &[remote]).unwrap();
    assert_eq!(merged.tables.task.len(), 1, "删除后又修改，应保留");
}

#[test]
fn 设置项按三方比较取未改的一端() {
    let mut base = empty_snapshot("base");
    base.settings.insert("theme_mode".into(), "dark".into());
    let mut local = empty_snapshot("local");
    local.settings.insert("theme_mode".into(), "dark".into());
    let mut remote = empty_snapshot("remote");
    remote.settings.insert("theme_mode".into(), "light".into());

    let (merged, stats) = merge_snapshots(&base, &local, &[remote]).unwrap();
    assert_eq!(merged.settings.get("theme_mode").map(String::as_str), Some("light"));
    assert_eq!(stats.conflicts, 0);
}

#[test]
fn 快照编码解码往返() {
    let mut snapshot = empty_snapshot("dev-a");
    snapshot.tables.task = vec![task_row("u1", "喝水", 10)];
    let bytes = encode_snapshot(&snapshot).unwrap();
    let decoded = decode_snapshot(&bytes).unwrap();
    assert_eq!(decoded.device_id, "dev-a");
    assert_eq!(decoded.tables.task.len(), 1);
}

pub(super) fn temp_db(tag: &str) -> (PathBuf, Db) {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = std::env::temp_dir().join(format!(
        "lifeboard_sync_{tag}_{}_{}_{nanos}.db",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    ));
    (path.clone(), Db::open(&path).unwrap())
}

pub(super) fn cleanup(path: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
    }
}

pub(super) fn insert_task(db: &Db, title: &str, updated_at: i64) -> i64 {
    db.with_writer(|conn| {
        conn.execute(
            "INSERT INTO task(title,sourceType,metricBucket,threshold,weight,remindLevel,\
             windowStartMinute,windowEndMinute,enabled,windows,startDate,endDate,repeatType,\
             weekdayMask,anchorDay,anchorMonth,ruleId,timeSource,doneRemindLevel,\
             doneToastEnabled,windowOffsetMinutes,updatedAt) \
             VALUES(?,'MANUAL','FLAG',1,1,0,0,1440,1,'0-1440','','','DAILY','',1,1,0,\
             'FOLLOW_RULE',0,0,0,?)",
            rusqlite::params![title, updated_at],
        )
        .map_err(|error| error.to_string())?;
        Ok(conn.last_insert_rowid())
    })
    .unwrap()
}

fn insert_record(db: &Db, task_id: i64) {
    db.with_writer(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO daily_record(taskId,date,value,completed,score,origin,updatedAt) \
             VALUES(?,'2026-12-01',1,1,1,'MANUAL',1000)",
            [task_id],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
    .unwrap()
}

fn count(db: &Db, sql: &str) -> i64 {
    db.with_writer(|conn| {
        let value: i64 = conn.query_row(sql, [], |row| row.get(0)).map_err(|error| error.to_string())?;
        Ok(value)
    })
    .unwrap()
}

#[test]
fn 导出落地后任务与打卡记录仍对应() {
    let (path_a, db_a) = temp_db("a");
    let task_id = insert_task(&db_a, "喝水", 1000);
    insert_record(&db_a, task_id);
    let snapshot = export_snapshot(&db_a, "dev-a", None).unwrap();
    drop(db_a);

    let (path_b, db_b) = temp_db("b");
    let stats = apply_snapshot(&db_b, &snapshot).unwrap();
    assert!(stats.rows >= 2);
    assert_eq!(count(&db_b, "SELECT count(*) FROM task"), 1);
    let title = db_b
        .with_writer(|conn| {
            let value: String = conn.query_row(
                "SELECT t.title FROM daily_record d JOIN task t ON t.id = d.taskId \
                 WHERE d.date = '2026-12-01'",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
            Ok(value)
        })
        .unwrap();
    assert_eq!(title, "喝水");
    drop(db_b);
    cleanup(&path_a);
    cleanup(&path_b);
}

#[test]
fn 两台设备自增id相同也不会串记录() {
    let (path_a, db_a) = temp_db("a2");
    let task_a = insert_task(&db_a, "A 的任务", 1000);
    insert_record(&db_a, task_a);
    let snapshot = export_snapshot(&db_a, "dev-a", None).unwrap();
    drop(db_a);

    let (path_b, db_b) = temp_db("b2");
    let task_b = insert_task(&db_b, "B 的任务", 999);
    assert_eq!(task_b, 1, "B 先建的任务同样拿到 id 1");
    apply_snapshot(&db_b, &snapshot).unwrap();

    assert_eq!(count(&db_b, "SELECT count(*) FROM task"), 2, "两条任务都应存在");
    let title = db_b
        .with_writer(|conn| {
            let value: String = conn.query_row(
                "SELECT t.title FROM daily_record d JOIN task t ON t.id = d.taskId \
                 WHERE d.date = '2026-12-01'",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
            Ok(value)
        })
        .unwrap();
    assert_eq!(title, "A 的任务", "打卡记录必须挂到 A 的任务上，而不是靠 id 撞上的那条");
    drop(db_b);
    cleanup(&path_a);
    cleanup(&path_b);
}

#[test]
fn 重复落地同一份快照结果不变() {
    let (path_a, db_a) = temp_db("a3");
    let task_id = insert_task(&db_a, "重复", 1000);
    insert_record(&db_a, task_id);
    let snapshot = export_snapshot(&db_a, "dev-a", None).unwrap();
    drop(db_a);

    let (path_b, db_b) = temp_db("b3");
    apply_snapshot(&db_b, &snapshot).unwrap();
    apply_snapshot(&db_b, &snapshot).unwrap();
    assert_eq!(count(&db_b, "SELECT count(*) FROM task"), 1);
    assert_eq!(count(&db_b, "SELECT count(*) FROM daily_record"), 1);
    drop(db_b);
    cleanup(&path_a);
    cleanup(&path_b);
}

#[test]
fn 远端schema更高时拒绝落地() {
    let (path, db) = temp_db("schema");
    let mut snapshot = empty_snapshot("dev");
    snapshot.schema = SCHEMA_VERSION + 1;
    let error = apply_snapshot(&db, &snapshot).unwrap_err();
    assert_eq!(error.code(), "SYNC_SCHEMA_TOO_NEW");
    drop(db);
    cleanup(&path);
}

#[test]
fn 两设备同步后删除任务及附属记录且不会复活() {
    let transport = FakeTransport::default();
    let root = "fake://root";
    let (path_a, a) = temp_db("deleted-a");
    let (path_b, b) = temp_db("deleted-b");
    let task = insert_task(&a, "删除测试", 1000);
    insert_record(&a, task);
    let base_a = run_sync(&transport, root, &a, "a", None, None).unwrap().merged;
    let base_b = run_sync(&transport, root, &b, "b", None, None).unwrap().merged;
    assert_eq!(count(&b, "SELECT count(*) FROM daily_record"), 1);

    crate::services::task_store::delete_task(&a, task).unwrap();
    let next = run_sync(&transport, root, &a, "a", None, Some(&base_a)).unwrap();
    assert_eq!(next.stats.deleted, 1);
    assert_eq!(count(&a, "SELECT count(*) FROM task"), 0);
    run_sync(&transport, root, &b, "b", None, Some(&base_b)).unwrap();
    assert_eq!(count(&b, "SELECT count(*) FROM task"), 0);
    assert_eq!(count(&b, "SELECT count(*) FROM daily_record"), 0);
    drop((a, b));
    cleanup(&path_a);
    cleanup(&path_b);
}

#[test]
fn 旧快照中的同编号自建源及指标映射到正确来源() {
    let (path_a, a) = temp_db("source-a");
    let (path_b, b) = temp_db("source-b");
    for (db, name, value) in [(&a, "来源 A", 4), (&b, "来源 B", 8)] {
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO custom_source(id,displayName,bucket,createdAt,updatedAt)
                 VALUES (1,?,'COUNT',0,0)",
                [name],
            ).map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO metric(sourceType,date,bucket,value,updatedAt)
                 VALUES ('CUSTOM_1','2026-12-01','COUNT',?,1000)",
                [value],
            ).map_err(|e| e.to_string())?;
            Ok(())
        }).unwrap();
    }
    let task = insert_task(&a, "使用 A", 1000);
    a.with_writer(|conn| {
        conn.execute("UPDATE task SET sourceType = 'CUSTOM_1' WHERE id = ?", [task])
            .map_err(|e| e.to_string())?;
        Ok(())
    }).unwrap();
    let mut legacy = export_snapshot(&a, "a", None).unwrap();
    legacy.format = 1;
    legacy.tables.task[0]["sourceType"] = json!("CUSTOM_1");
    legacy.tables.metric[0]["sourceType"] = json!("CUSTOM_1");
    let remote = decode_snapshot(&encode_snapshot(&legacy).unwrap()).unwrap();

    let local = export_snapshot(&b, "b", None).unwrap();
    let (merged, _) = merge_snapshots(&empty_snapshot("b"), &local, &[remote]).unwrap();
    apply_snapshot(&b, &merged).unwrap();
    assert_eq!(count(&b, "SELECT count(*) FROM metric"), 2);
    assert_eq!(count(&b, "SELECT count(*) FROM task WHERE sourceType = 'CUSTOM_2'"), 1);
    assert_eq!(count(&b, "SELECT count(*) FROM metric WHERE sourceType = 'CUSTOM_2' AND value = 4"), 1);
    assert_eq!(count(&b, "SELECT count(*) FROM metric WHERE sourceType = 'CUSTOM_1' AND value = 8"), 1);
    drop((a, b));
    cleanup(&path_a);
    cleanup(&path_b);
}

#[test]
fn 网格布局随备份写入并在目标设备还原() {
    #[derive(Default)]
    struct MemorySettings(std::sync::Mutex<BTreeMap<String, String>>);
    impl crate::platform::SettingsStore for MemorySettings {
        fn contains(&self, key: &str) -> bool { self.0.lock().unwrap().contains_key(key) }
        fn get(&self, key: &str) -> String { self.0.lock().unwrap().get(key).cloned().unwrap_or_default() }
        fn put(&self, key: &str, value: &str) {
            self.0.lock().unwrap().insert(key.to_owned(), value.to_owned());
        }
    }

    use crate::platform::SettingsStore;
    let (path_a, a) = temp_db("grid-a");
    let (path_b, b) = temp_db("grid-b");
    a.with_writer(|conn| {
        conn.execute(
            "INSERT INTO dashboard_tab(tabId,name,`order`,isBuiltin,enabled,updatedAt)
             VALUES ('tab-grid','面板',0,0,1,1000)",
            [],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }).unwrap();
    let settings_a = MemorySettings::default();
    settings_a.put("web.panel.grid.tab-grid", r#"{"v":1,"items":[]}"#);
    settings_a.put("web.panel.grid.free.tab-grid", "true");
    settings_a.put("proxy_url", "unsynced");
    let settings_b = MemorySettings::default();

    let bytes = export_local(&a, "a", Some(&settings_a)).unwrap();
    import_local(&b, &bytes, Some(&settings_b)).unwrap();
    assert_eq!(settings_b.get("web.panel.grid.tab-grid"), r#"{"v":1,"items":[]}"#);
    assert_eq!(settings_b.get("web.panel.grid.free.tab-grid"), "true");
    assert!(!settings_b.contains("proxy_url"));
    drop((a, b));
    cleanup(&path_a);
    cleanup(&path_b);
}

#[test]
fn 沉浸页地址配置随同步并重建索引() {
    #[derive(Default)]
    struct MemorySettings(std::sync::Mutex<BTreeMap<String, String>>);
    impl crate::platform::SettingsStore for MemorySettings {
        fn contains(&self, key: &str) -> bool { self.0.lock().unwrap().contains_key(key) }
        fn get(&self, key: &str) -> String { self.0.lock().unwrap().get(key).cloned().unwrap_or_default() }
        fn put(&self, key: &str, value: &str) {
            self.0.lock().unwrap().insert(key.to_owned(), value.to_owned());
        }
    }

    use crate::platform::SettingsStore;
    let (path_a, a) = temp_db("surface-config-a");
    let (path_b, b) = temp_db("surface-config-b");
    let settings_a = MemorySettings::default();
    // 走真实保存路径，确保索引由 save 维护
    crate::services::surface_config::save(
        Some(&settings_a),
        "com.demo",
        &["http://192.168.1.8:8080".to_string()],
        true,
        crate::services::surface_config::BACK_MINIMIZE,
    )
    .unwrap();
    let settings_b = MemorySettings::default();

    let bytes = export_local(&a, "a", Some(&settings_a)).unwrap();
    import_local(&b, &bytes, Some(&settings_b)).unwrap();

    let restored = crate::services::surface_config::load(Some(&settings_b), "com.demo")
        .expect("地址配置应随同步到达");
    assert_eq!(restored.urls, vec!["http://192.168.1.8:8080".to_string()]);
    assert!(restored.prefer_fastest);
    assert_eq!(
        crate::services::surface_config::indexed(&settings_b),
        vec!["com.demo".to_string()],
        "索引应随同步重建，保证再次导出不漏条目"
    );

    drop((a, b));
    cleanup(&path_a);
    cleanup(&path_b);
}

/// 进程内假设置：验证范围开关与设置段行为。
#[derive(Default)]
pub(super) struct ScopeSettings(pub std::sync::Mutex<BTreeMap<String, String>>);

impl ScopeSettings {
    pub(super) fn with_scopes(scopes: &str) -> Self {
        let settings = Self::default();
        settings.0.lock().unwrap().insert("sync.scopes".into(), scopes.into());
        settings
    }
}

impl crate::platform::SettingsStore for ScopeSettings {
    fn contains(&self, key: &str) -> bool {
        self.0.lock().unwrap().contains_key(key)
    }
    fn get(&self, key: &str) -> String {
        self.0.lock().unwrap().get(key).cloned().unwrap_or_default()
    }
    fn put(&self, key: &str, value: &str) {
        self.0.lock().unwrap().insert(key.to_owned(), value.to_owned());
    }
}

fn insert_credential(db: &Db, slot: &str, text: &str, secret: bool) {
    db.with_writer(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO plugin_credential\
                 (pluginId, instanceId, slot, cipherText, updatedAt, secret) \
             VALUES ('com.p', '', ?, ?, 1000, ?)",
            rusqlite::params![slot, text, i64::from(secret)],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn 默认范围不导出插件表() {
    let (path, db) = temp_db("scope-default");
    insert_credential(&db, "account", "alice", false);
    db.with_writer(|conn| {
        conn.execute(
            "INSERT INTO plugin_raw_record\
                 (pluginId, instanceId, date, metricKey, timestamp, value, detail, seq) \
             VALUES ('com.p', '', '2026-12-10', 'steps', 1, 100, '{}', 1)",
            [],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
    .unwrap();

    let snapshot = export_snapshot(&db, "dev-a", None).unwrap();
    assert!(snapshot.tables.plugin_credential.is_empty());
    assert!(snapshot.tables.plugin_raw_record.is_empty());
    assert!(snapshot.tables.plugin_dataset.is_empty());
    drop(db);
    cleanup(&path);
}

#[test]
fn 开启插件配置范围只同步非密凭据并生成重登提示() {
    let (path_a, a) = temp_db("scope-config-a");
    insert_credential(&a, "account", "alice", false);
    insert_credential(&a, "token", "cipher-blob", true);
    let settings_a = ScopeSettings::with_scopes("core,pluginConfig");

    let snapshot = export_snapshot(&a, "dev-a", Some(&settings_a)).unwrap();
    assert_eq!(snapshot.tables.plugin_credential.len(), 1);
    assert_eq!(snapshot.tables.plugin_credential[0]["slot"], "account");
    assert_eq!(snapshot.tables.plugin_credential[0]["cipherText"], "alice");
    assert_eq!(snapshot.tables.plugin_credential_hint.len(), 1);
    assert_eq!(snapshot.tables.plugin_credential_hint[0]["slot"], "token");

    let (path_b, b) = temp_db("scope-config-b");
    apply_snapshot(&b, &snapshot).unwrap();
    let (secret, text) = b
        .with_writer(|conn| {
            let row: (i64, String) = conn
                .query_row(
                    "SELECT secret, cipherText FROM plugin_credential \
                     WHERE pluginId = 'com.p' AND slot = 'account'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(|error| error.to_string())?;
            Ok(row)
        })
        .unwrap();
    assert_eq!(secret, 0);
    assert_eq!(text, "alice");
    assert_eq!(
        count(&b, "SELECT COUNT(*) FROM plugin_credential_hint"),
        1,
        "密文槽位应变成「需重登」提示"
    );

    drop((a, b));
    cleanup(&path_a);
    cleanup(&path_b);
}

#[test]
fn 原始条目按业务键往返且重复落地不翻倍() {
    let (path_a, a) = temp_db("scope-data-a");
    a.with_writer(|conn| {
        conn.execute(
            "INSERT INTO plugin_raw_record\
                 (pluginId, instanceId, date, metricKey, timestamp, value, detail, seq) \
             VALUES ('com.p', '', '2026-12-10', 'steps', 1, 100, '{}', 1)",
            [],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
    .unwrap();
    let settings = ScopeSettings::with_scopes("core,pluginData");
    let snapshot = export_snapshot(&a, "dev-a", Some(&settings)).unwrap();
    assert_eq!(snapshot.tables.plugin_raw_record.len(), 1);
    assert!(snapshot.tables.plugin_raw_record[0].get("id").is_none(), "自增 id 不应跨端");

    let (path_b, b) = temp_db("scope-data-b");
    apply_snapshot(&b, &snapshot).unwrap();
    apply_snapshot(&b, &snapshot).unwrap();
    assert_eq!(count(&b, "SELECT COUNT(*) FROM plugin_raw_record"), 1);

    drop((a, b));
    cleanup(&path_a);
    cleanup(&path_b);
}

#[test]
fn 数据集镜像导入续号且内容未变不重复推进() {
    let (path_a, a) = temp_db("scope-dataset-a");
    a.with_writer(|conn| {
        conn.execute(
            "INSERT INTO plugin_dataset\
                 (providerPluginId, providerInstanceId, datasetKey, schemaVersion, seq, \
                  recordId, timestamp, payload, bytes, createdAt, updatedAt) \
             VALUES ('com.p', '', 'bills', 1, 7, 'r1', 1000, '{\"v\":1}', 7, 100, 100)",
            [],
        )
        .map_err(|error| error.to_string())?;
        conn.execute(
            "INSERT INTO plugin_dataset_state\
                 (providerPluginId, providerInstanceId, datasetKey, schemaVersion, cursor, lastSeq, updatedAt) \
             VALUES ('com.p', '', 'bills', 1, '', 7, 100)",
            [],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
    .unwrap();
    let settings = ScopeSettings::with_scopes("core,pluginDatasets");
    let snapshot = export_snapshot(&a, "dev-a", Some(&settings)).unwrap();
    assert_eq!(snapshot.tables.plugin_dataset.len(), 1);
    assert!(snapshot.tables.plugin_dataset[0].get("seq").is_none(), "seq 是本机语义");

    let (path_b, b) = temp_db("scope-dataset-b");
    apply_snapshot(&b, &snapshot).unwrap();
    let seq = b
        .with_writer(|conn| {
            conn.query_row("SELECT seq FROM plugin_dataset", [], |row| row.get::<_, i64>(0))
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(seq, 1, "导入应在本地 lastSeq 之后重新编号");

    apply_snapshot(&b, &snapshot).unwrap();
    assert_eq!(count(&b, "SELECT COUNT(*) FROM plugin_dataset"), 1, "内容未变不应重复");
    assert_eq!(
        b.with_writer(|conn| {
            conn.query_row(
                "SELECT lastSeq FROM plugin_dataset_state",
                [],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|error| error.to_string())
        })
        .unwrap(),
        1,
        "consumer 游标无需改动即可读到新记录"
    );

    drop((a, b));
    cleanup(&path_a);
    cleanup(&path_b);
}

#[test]
fn 恢复备份只清空已启用范围的表() {
    let (path_src, src) = temp_db("scope-restore-src");
    let (path_dst, dst) = temp_db("scope-restore-dst");
    insert_task(&src, "备份里的任务", 1000);
    dst.with_writer(|conn| {
        conn.execute(
            "INSERT INTO plugin_raw_record\
                 (pluginId, instanceId, date, metricKey, timestamp, value, detail, seq) \
             VALUES ('com.p', '', '2026-12-10', 'steps', 1, 100, '{}', 1)",
            [],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
    .unwrap();

    let snapshot = export_snapshot(&src, "dev-a", None).unwrap();
    replace_snapshot(&dst, &snapshot, SyncScopes::default()).unwrap();
    assert_eq!(
        count(&dst, "SELECT COUNT(*) FROM plugin_raw_record"),
        1,
        "未启用插件数据范围时，恢复核心数据不能清掉采集数据"
    );
    assert_eq!(count(&dst, "SELECT COUNT(*) FROM task"), 1);

    replace_snapshot(
        &dst,
        &snapshot,
        SyncScopes {
            plugin_data: true,
            ..SyncScopes::default()
        },
    )
    .unwrap();
    assert_eq!(
        count(&dst, "SELECT COUNT(*) FROM plugin_raw_record"),
        0,
        "启用插件数据范围后，恢复应按范围清空"
    );

    drop((src, dst));
    cleanup(&path_src);
    cleanup(&path_dst);
}

/// 进程内假传输：验证编排流程，不涉及真实网络。
#[derive(Default)]
struct FakeTransport {
    files: std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>,
}

impl SyncTransport for FakeTransport {
    fn ensure_dir(&self, _url: &str) -> Result<(), TransportError> {
        Ok(())
    }

    fn get(&self, url: &str) -> Result<Option<RemoteObject>, TransportError> {
        let files = self.files.lock().unwrap();
        Ok(files.get(url).map(|bytes| RemoteObject {
            bytes: bytes.clone(),
            etag: Some(format!("etag-{}", bytes.len())),
        }))
    }

    fn put(
        &self,
        url: &str,
        body: &[u8],
        _if_match: Option<&str>,
    ) -> Result<Option<String>, TransportError> {
        let mut files = self.files.lock().unwrap();
        files.insert(url.to_string(), body.to_vec());
        Ok(Some(format!("etag-{}", body.len())))
    }
}

#[test]
fn 两台设备通过传输层完成往返且不重复() {
    let transport = FakeTransport::default();
    let root = "fake://root";

    let (path_a, db_a) = temp_db("ra");
    let task_id = insert_task(&db_a, "共享任务", 1000);
    insert_record(&db_a, task_id);
    run_sync(&transport, root, &db_a, "dev-a", None, None).unwrap();

    let (path_b, db_b) = temp_db("rb");
    let outcome = run_sync(&transport, root, &db_b, "dev-b", None, None).unwrap();
    assert_eq!(count(&db_b, "SELECT count(*) FROM task"), 1);
    assert_eq!(outcome.devices, 2, "设备列表应包含两台");

    // A 再同步一次，读到 B 的文件也不该产生重复
    run_sync(&transport, root, &db_a, "dev-a", None, None).unwrap();
    assert_eq!(count(&db_a, "SELECT count(*) FROM task"), 1);
    assert_eq!(count(&db_a, "SELECT count(*) FROM daily_record"), 1);

    drop(db_a);
    drop(db_b);
    cleanup(&path_a);
    cleanup(&path_b);
}
