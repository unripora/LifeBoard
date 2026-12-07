//! 同步与恢复后的连击行为回归；数据库产物固定放在仓库 tmp。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::OptionalExtension;
use serde_json::json;

use super::{apply_snapshot, export_local, export_snapshot, import_local};
use crate::db::Db;
use crate::services::task_store;

struct TestDb {
    db: Option<Db>,
    path: PathBuf,
}

impl TestDb {
    fn new(tag: &str) -> Self {
        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../tmp/sync-streak-tests")
            .join(format!(
                "{tag}-{}-{}-{nanos}.db",
                std::process::id(),
                SEQUENCE.fetch_add(1, Ordering::Relaxed),
            ));
        let db = Some(Db::open(&path).unwrap());
        Self { db, path }
    }

    fn db(&self) -> &Db {
        self.db.as_ref().unwrap()
    }
}

impl Drop for TestDb {
    fn drop(&mut self) {
        drop(self.db.take());
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", self.path.display()));
        }
    }
}

fn insert_task(db: &Db, title: &str) -> i64 {
    db.with_writer(|conn| {
        conn.execute(
            "INSERT INTO task(title,sourceType,metricBucket,threshold,weight,remindLevel,
             windowStartMinute,windowEndMinute,enabled,windows,startDate,endDate,repeatType,
             weekdayMask,anchorDay,anchorMonth,ruleId,timeSource,doneRemindLevel,
             doneToastEnabled,windowOffsetMinutes,updatedAt)
             VALUES (?,'MANUAL','FLAG',1,1,0,0,1440,1,'0-1440','','','DAILY','',1,1,0,
             'FOLLOW_RULE',0,0,0,1000)",
            [title],
        )
        .map_err(|error| error.to_string())?;
        Ok(conn.last_insert_rowid())
    })
    .unwrap()
}

fn record(db: &Db, task_id: i64, date: &str, completed: bool) {
    let value = if completed { 1.0 } else { 0.0 };
    task_store::save_record(db, task_id, date, value, completed, value, "MANUAL").unwrap();
    task_store::refresh_streak(db, task_id, date, completed).unwrap();
}

fn task_id(db: &Db, title: &str) -> i64 {
    db.with_writer(|conn| {
        conn.query_row("SELECT id FROM task WHERE title = ?", [title], |row| {
            row.get(0)
        })
        .map_err(|error| error.to_string())
    })
    .unwrap()
}

fn streak(db: &Db, task_id: i64) -> Option<(i64, i64, Option<String>)> {
    db.with_writer(|conn| {
        conn.query_row(
            "SELECT currentStreak,bestStreak,lastDate FROM streak WHERE taskId = ?",
            [task_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|error| error.to_string())
    })
    .unwrap()
}

fn set_stale_streak(db: &Db, task_id: i64) {
    db.with_writer(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO streak(taskId,currentStreak,bestStreak,lastDate)
             VALUES (?,41,42,'2026-11-30')",
            [task_id],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
    .unwrap();
}

fn count(db: &Db, table: &str) -> i64 {
    db.with_writer(|conn| {
        conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .map_err(|error| error.to_string())
    })
    .unwrap()
}

#[test]
fn 接收远端历史打卡后按本地任务id重建连击并保留本地记录() {
    let source = TestDb::new("source");
    let remote_task = insert_task(source.db(), "远端任务");
    record(source.db(), remote_task, "2026-12-01", true);
    record(source.db(), remote_task, "2026-12-02", true);
    let snapshot = export_snapshot(source.db(), "source", None).unwrap();

    let target = TestDb::new("target");
    let local_task = insert_task(target.db(), "本地任务");
    record(target.db(), local_task, "2026-12-01", true);
    set_stale_streak(target.db(), 999);

    apply_snapshot(target.db(), &snapshot).unwrap();
    apply_snapshot(target.db(), &snapshot).unwrap();
    let mapped_task = task_id(target.db(), "远端任务");
    assert_ne!(mapped_task, remote_task);
    assert_eq!(
        streak(target.db(), mapped_task),
        Some((2, 2, Some("2026-12-02".into())))
    );
    assert_eq!(
        streak(target.db(), local_task),
        Some((1, 1, Some("2026-12-01".into())))
    );
    assert_eq!(streak(target.db(), 999), None);
    assert_eq!(count(target.db(), "streak"), 2);
}

#[test]
fn 同步历史断日与未完成会重置当前连击但保留历史最佳() {
    let source = TestDb::new("gaps-source");
    let remote_task = insert_task(source.db(), "连击任务");
    for date in ["2026-12-01", "2026-12-02", "2026-12-03"] {
        record(source.db(), remote_task, date, true);
    }
    record(source.db(), remote_task, "2026-12-04", false);
    record(source.db(), remote_task, "2026-12-05", true);
    record(source.db(), remote_task, "2026-12-07", true);
    let target = TestDb::new("gaps-target");
    let snapshot = export_snapshot(source.db(), "source", None).unwrap();
    apply_snapshot(target.db(), &snapshot).unwrap();
    let mapped_task = task_id(target.db(), "连击任务");
    assert_eq!(
        streak(target.db(), mapped_task),
        Some((1, 3, Some("2026-12-07".into())))
    );

    record(source.db(), remote_task, "2026-12-08", false);
    let snapshot = export_snapshot(source.db(), "source", None).unwrap();
    apply_snapshot(target.db(), &snapshot).unwrap();
    assert_eq!(
        streak(target.db(), mapped_task),
        Some((0, 3, Some("2026-12-07".into())))
    );
}

#[test]
fn 恢复备份后连击绑定新的任务id且不保留旧状态() {
    let fixture = TestDb::new("restore");
    let original_id = insert_task(fixture.db(), "原始任务");
    record(fixture.db(), original_id, "2026-12-01", true);
    record(fixture.db(), original_id, "2026-12-02", true);
    let backup = export_local(fixture.db(), "device", None).unwrap();

    record(fixture.db(), original_id, "2026-12-03", true);
    let discarded_id = insert_task(fixture.db(), "后来任务");
    record(fixture.db(), discarded_id, "2026-12-03", true);
    set_stale_streak(fixture.db(), 999);

    import_local(fixture.db(), &backup, None).unwrap();
    let restored_id = task_id(fixture.db(), "原始任务");
    assert!(restored_id > discarded_id, "整体恢复后任务使用新的自增 ID");
    assert_eq!(
        streak(fixture.db(), restored_id),
        Some((2, 2, Some("2026-12-02".into())))
    );
    assert_eq!(streak(fixture.db(), original_id), None);
    assert_eq!(streak(fixture.db(), discarded_id), None);
    assert_eq!(streak(fixture.db(), 999), None);
    assert_eq!(count(fixture.db(), "task"), 1);
    assert_eq!(count(fixture.db(), "daily_record"), 2);
    assert_eq!(count(fixture.db(), "streak"), 1);
}

#[test]
fn 快照后续写入失败时连击与任务在同一事务回滚() {
    let source = TestDb::new("rollback-source");
    let remote_task = insert_task(source.db(), "远端任务");
    record(source.db(), remote_task, "2026-12-01", true);
    record(source.db(), remote_task, "2026-12-02", true);
    let mut snapshot = export_snapshot(source.db(), "source", None).unwrap();
    snapshot.tables.dashboard_card.push(json!({
        "cardId": "orphan-card", "type": "METRIC", "sourceKey": null, "metricKey": null,
        "order": 0, "tabId": "missing-tab", "configJson": null, "enabled": 1, "updatedAt": 1000,
    }));

    let target = TestDb::new("rollback-target");
    let local_task = insert_task(target.db(), "必须保留");
    record(target.db(), local_task, "2026-12-01", true);
    set_stale_streak(target.db(), local_task);
    let before = streak(target.db(), local_task);
    assert!(apply_snapshot(target.db(), &snapshot).is_err());
    assert_eq!(count(target.db(), "task"), 1);
    assert_eq!(task_id(target.db(), "必须保留"), local_task);
    assert_eq!(count(target.db(), "daily_record"), 1);
    assert_eq!(count(target.db(), "streak"), 1);
    assert_eq!(streak(target.db(), local_task), before);
    assert_eq!(before, Some((41, 42, Some("2026-11-30".into()))));
    target
        .db()
        .with_writer(|conn| {
            let mapped: i64 = conn
                .query_row("SELECT count(*) FROM sync_uid WHERE kind = 'task'", [], |row| {
                    row.get(0)
                })
                .map_err(|error| error.to_string())?;
            assert_eq!(mapped, 0, "失败快照也不能残留新任务的 UID 映射");
            Ok(())
        })
        .unwrap();
}
