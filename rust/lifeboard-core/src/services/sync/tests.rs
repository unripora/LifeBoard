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

fn empty_snapshot(device: &str) -> SyncSnapshot {
    SyncSnapshot {
        format: FORMAT_VERSION,
        schema: SCHEMA_VERSION,
        device_id: device.to_string(),
        exported_at: 0,
        tables: SyncTables::default(),
        settings: BTreeMap::new(),
    }
}

fn task_row(uid: &str, title: &str, updated_at: i64) -> Value {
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

fn temp_db(tag: &str) -> (PathBuf, Db) {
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

fn cleanup(path: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
    }
}

fn insert_task(db: &Db, title: &str, updated_at: i64) -> i64 {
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
