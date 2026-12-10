//! 近期同步边界的行为回归。

use super::*;
use super::tests::{cleanup, empty_snapshot, insert_task, task_row, temp_db};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;

fn metric_row(instance: &str, value: i64, updated_at: i64) -> Value {
    json!({
        "sourceType": "PLUGIN_demo:steps", "instanceId": instance,
        "date": "2026-12-08", "bucket": "STEPS", "value": value, "updatedAt": updated_at,
    })
}

fn metric_values(snapshot: &SyncSnapshot) -> std::collections::BTreeMap<String, i64> {
    snapshot.tables.metric.iter().map(|row| (
        row.get("instanceId").and_then(Value::as_str).unwrap_or("").to_string(),
        row["value"].as_i64().unwrap(),
    )).collect()
}

#[test]
fn 多账号同日指标双向合并只仲裁同一账号() {
    let mut base = empty_snapshot("base");
    base.tables.metric = vec![metric_row("", 1000, 10), metric_row("inst_b", 9000, 10)];
    let mut left = base.clone();
    left.tables.metric[0] = metric_row("", 2000, 20);
    let mut right = base.clone();
    right.tables.metric[1] = metric_row("inst_b", 9500, 30);
    for (local, remote) in [(&left, &right), (&right, &left)] {
        let (merged, stats) = merge_snapshots(&base, local, &[remote.clone()]).unwrap();
        assert_eq!(merged.tables.metric.len(), 2);
        assert_eq!(metric_values(&merged), [("".into(), 2000), ("inst_b".into(), 9500)].into());
        assert_eq!(stats.conflicts, 0, "不同账号的改动不应互报冲突");
    }
}

#[test]
fn 本地多账号累加器并入空远端仍保留全部账号() {
    let empty = empty_snapshot("empty");
    let mut local = empty_snapshot("local");
    local.tables.metric = vec![metric_row("", 1000, 10), metric_row("inst_b", 9000, 20)];
    let (merged, _) = merge_snapshots(&empty, &local, &[empty.clone(), local.clone()]).unwrap();
    assert_eq!(merged.tables.metric.len(), 2);
    assert_eq!(metric_values(&merged), metric_values(&local));
}

#[test]
fn 缺省实例的旧指标与显式默认实例合并但不碰新账号() {
    let empty = empty_snapshot("empty");
    let mut legacy = empty_snapshot("legacy");
    let mut old = metric_row("", 1000, 10);
    old.as_object_mut().unwrap().remove("instanceId");
    legacy.tables.metric = vec![old];
    let mut modern = empty_snapshot("modern");
    modern.tables.metric = vec![metric_row("", 2000, 20), metric_row("inst_b", 9000, 30)];
    for (local, remote) in [(&legacy, &modern), (&modern, &legacy)] {
        let (merged, _) = merge_snapshots(&empty, local, &[remote.clone()]).unwrap();
        assert_eq!(merged.tables.metric.len(), 2);
        assert_eq!(metric_values(&merged), metric_values(&modern));
    }
}

#[test]
fn 多账号同步上传与空设备落地都保留两行() {
    let transport = RecordingTransport::default();
    let (left_path, left_db) = temp_db("multi-account-left");
    let (right_path, right_db) = temp_db("multi-account-right");
    left_db.with_writer(|conn| {
        for (instance, value) in [("", 1000), ("inst_b", 9000)] {
            conn.execute(
                "INSERT INTO metric(sourceType,instanceId,date,bucket,value,updatedAt) \
                 VALUES ('PLUGIN_demo:steps',?,'2026-12-08','STEPS',?,100)",
                rusqlite::params![instance, value],
            ).map_err(|error| error.to_string())?;
        }
        Ok(())
    }).unwrap();
    run_sync(&transport, "fake://root", &left_db, "left", None, None).unwrap();
    let right = run_sync(&transport, "fake://root", &right_db, "right", None, None).unwrap();
    assert_eq!(right.merged.tables.metric.len(), 2);
    right_db.with_writer(|conn| {
        let count: i64 = conn.query_row("SELECT count(*) FROM metric", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        assert_eq!(count, 2, "空设备不能漏掉其中一个账号");
        Ok(())
    }).unwrap();
    run_sync(&transport, "fake://root", &left_db, "left", None, None).unwrap();
    for device in ["left", "right"] {
        let url = format!("fake://root/devices/{device}.json.gz");
        let uploaded = decode_snapshot(&transport.files.lock().unwrap()[&url]).unwrap();
        assert_eq!(uploaded.tables.metric.len(), 2);
    }
    drop(left_db);
    drop(right_db);
    cleanup(&left_path);
    cleanup(&right_path);
}

#[test]
fn 相同时间戳的多端修改最终收敛且不受本地id影响() {
    let mut base = empty_snapshot("base");
    base.tables.task = vec![task_row("u1", "原始", 10)];
    let snapshots: Vec<_> = [(50, "甲"), (2, "乙"), (99, "丙")]
        .into_iter()
        .map(|(id, title)| {
            let mut snapshot = empty_snapshot(title);
            let mut row = task_row("u1", title, 20);
            row["id"] = json!(id);
            snapshot.tables.task = vec![row];
            snapshot
        })
        .collect();
    let mut expected = None;
    for order in [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] {
        let (merged, _) = merge_snapshots(
            &base,
            &snapshots[order[0]],
            &[snapshots[order[1]].clone(), snapshots[order[2]].clone()],
        ).unwrap();
        let title = merged.tables.task[0]["title"].clone();
        assert_eq!(expected.get_or_insert(title.clone()), &title);
    }
}

#[test]
fn 同一秒仅一端修改时保留真实修改() {
    let mut base = empty_snapshot("base");
    base.tables.task = vec![task_row("u1", "z-original", 1000)];
    let mut edited = base.clone();
    edited.tables.task[0]["title"] = json!("a-edited");
    for (local, remote) in [(&base, &edited), (&edited, &base)] {
        let (merged, stats) = merge_snapshots(&base, local, &[remote.clone()]).unwrap();
        assert_eq!(merged.tables.task[0]["title"], "a-edited");
        assert_eq!(stats.conflicts, 0);
    }
}

#[test]
fn 不同本地id不会将单端修改误报为冲突() {
    let mut base = empty_snapshot("base");
    base.tables.task = vec![task_row("u1", "原始", 10)];
    let mut local = base.clone();
    local.tables.task[0]["id"] = json!(42);
    let mut remote = base.clone();
    remote.tables.task[0]["id"] = json!(8);
    remote.tables.task[0]["title"] = json!("远端修改");
    remote.tables.task[0]["updatedAt"] = json!(20);
    let (merged, stats) = merge_snapshots(&base, &local, &[remote]).unwrap();
    assert_eq!(merged.tables.task[0]["title"], "远端修改");
    assert_eq!(stats.conflicts, 0);
}

#[test]
fn 相同时间戳的打卡并集不影响其他字段的收敛() {
    let base = empty_snapshot("base");
    let snapshots: Vec<_> = [(0, 3), (1, 2), (0, 1)]
        .into_iter()
        .map(|(completed, value)| {
            let mut snapshot = empty_snapshot("device");
            snapshot.tables.daily_record = vec![json!({
                "taskUid": "u1", "date": "2026-12-01", "updatedAt": 1000,
                "completed": completed, "value": value,
            })];
            snapshot
        })
        .collect();
    let mut expected = None;
    for order in [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] {
        let (merged, _) = merge_snapshots(&base, &snapshots[order[0]], &[
            snapshots[order[1]].clone(), snapshots[order[2]].clone(),
        ]).unwrap();
        let row = &merged.tables.daily_record[0];
        assert_eq!(row["completed"], 1);
        assert_eq!(expected.get_or_insert(row.clone()), row);
    }
}

#[derive(Default)]
struct RecordingTransport {
    files: Mutex<HashMap<String, Vec<u8>>>,
    writes: Mutex<Vec<String>>,
}

impl SyncTransport for RecordingTransport {
    fn ensure_dir(&self, _: &str) -> Result<(), TransportError> { Ok(()) }

    fn get(&self, url: &str) -> Result<Option<RemoteObject>, TransportError> {
        Ok(self.files.lock().unwrap().get(url).map(|bytes| RemoteObject {
            bytes: bytes.clone(), etag: Some("\"etag\"".into()),
        }))
    }

    fn put(&self, url: &str, bytes: &[u8], _: Option<&str>) -> Result<Option<String>, TransportError> {
        self.files.lock().unwrap().insert(url.into(), bytes.to_vec());
        self.writes.lock().unwrap().push(url.into());
        Ok(Some("\"etag\"".into()))
    }
}

#[test]
fn workflow_job_删除墓碑跨设备同步后不会复活() {
    let transport = RecordingTransport::default();
    let (left_path, left_db) = temp_db("workflow-delete-left");
    let (right_path, right_db) = temp_db("workflow-delete-right");
    left_db.with_writer(|conn| {
        conn.execute(
            "INSERT INTO workflow_job(name, enabled, matchMode, triggersJson, actionsJson, \
             remindLevel, finishRemindLevel, satisfiedTriggers, updatedAt) \
             VALUES ('待删除', 1, 'ANY', '[]', '[]', 1, 0, '{}', 100)",
            [],
        ).map_err(|error| error.to_string())?;
        Ok(())
    }).unwrap();

    let left_first = run_sync(&transport, "fake://root", &left_db, "left", None, None).unwrap();
    let right_first = run_sync(&transport, "fake://root", &right_db, "right", None, None).unwrap();
    assert_eq!(right_first.merged.tables.workflow_job.len(), 1);
    let local_id = right_db.with_writer(|conn| {
        conn.query_row("SELECT id FROM workflow_job", [], |row| row.get::<_, i64>(0))
            .map_err(|error| error.to_string())
    }).unwrap();

    assert!(crate::services::workflow::store::delete_job(&left_db, 1).unwrap());
    let left_deleted = run_sync(
        &transport,
        "fake://root",
        &left_db,
        "left",
        None,
        Some(&left_first.merged),
    ).unwrap();
    assert!(left_deleted.merged.tables.workflow_job.is_empty());
    assert!(left_deleted.merged.tables.sync_tombstone.iter().any(|row| {
        row["kind"] == "workflow_job" && row["uid"].as_str().is_some()
    }));

    let right_after_delete = run_sync(
        &transport,
        "fake://root",
        &right_db,
        "right",
        None,
        Some(&right_first.merged),
    ).unwrap();
    assert!(right_after_delete.merged.tables.workflow_job.is_empty());
    right_db.with_writer(|conn| {
        let count: i64 = conn.query_row("SELECT count(*) FROM workflow_job WHERE id = ?", [local_id], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        assert_eq!(count, 0, "远端墓碑落地后不应再次 upsert 工作流");
        Ok(())
    }).unwrap();

    drop(left_db);
    drop(right_db);
    cleanup(&left_path);
    cleanup(&right_path);
}

#[test]
fn 无业务变化跳过上传且实际修改仍会上传() {
    let transport = RecordingTransport::default();
    let (path, db) = temp_db("unchanged-upload");
    let task_id = insert_task(&db, "原始任务", 1000);
    let base = run_sync(&transport, "fake://root", &db, "local", None, None).unwrap().merged;

    // 模拟上一份快照来自另一设备的行 ID、行顺序及导出时间，内容仍相同。
    let own_url = "fake://root/devices/local.json.gz";
    let mut old = base.clone();
    old.exported_at = 1;
    old.tables.task[0]["id"] = json!(999);
    old.tables.task.reverse();
    transport.files.lock().unwrap().insert(own_url.into(), encode_snapshot(&old).unwrap());
    transport.writes.lock().unwrap().clear();
    let outcome = run_sync(&transport, "fake://root", &db, "local", None, Some(&base)).unwrap();
    assert!(transport.writes.lock().unwrap().is_empty(), "无变化同步不能覆盖状态与安全备份");

    db.with_writer(|conn| {
        conn.execute("UPDATE task SET title = '已修改', updatedAt = 2000 WHERE id = ?", [task_id])
            .map_err(|error| error.to_string())?;
        Ok(())
    }).unwrap();
    run_sync(&transport, "fake://root", &db, "local", None, Some(&outcome.merged)).unwrap();
    let writes = transport.writes.lock().unwrap();
    assert_eq!(writes.as_slice(), ["fake://root/backups/local.json.gz", own_url]);
    let stored = decode_snapshot(&transport.files.lock().unwrap()[own_url]).unwrap();
    assert_eq!(stored.tables.task[0]["title"], Value::from("已修改"));
    drop(db);
    cleanup(&path);
}

#[test]
fn 首次直接云端备份会先创建根目录() {
    struct StrictDirectories {
        directories: Mutex<std::collections::HashSet<String>>,
        transport: RecordingTransport,
    }
    impl SyncTransport for StrictDirectories {
        fn ensure_dir(&self, url: &str) -> Result<(), TransportError> {
            let parent = url.rsplit_once('/').unwrap().0;
            let mut dirs = self.directories.lock().unwrap();
            if !dirs.contains(parent) {
                return Err(TransportError::Protocol("父目录不存在".into()));
            }
            dirs.insert(url.into());
            Ok(())
        }
        fn get(&self, url: &str) -> Result<Option<RemoteObject>, TransportError> {
            self.transport.get(url)
        }
        fn put(&self, url: &str, bytes: &[u8], condition: Option<&str>) -> Result<Option<String>, TransportError> {
            if !self.directories.lock().unwrap().contains(url.rsplit_once('/').unwrap().0) {
                return Err(TransportError::Protocol("父目录不存在".into()));
            }
            self.transport.put(url, bytes, condition)
        }
    }
    let transport = StrictDirectories {
        directories: Mutex::new(["fake://account".into()].into_iter().collect()),
        transport: RecordingTransport::default(),
    };
    let (path, db) = temp_db("fresh-backup");
    insert_task(&db, "直接备份", 1000);
    let backups = backup_now(&transport, "fake://account/lifeboard", &db, "local", None, "manual").unwrap();
    assert_eq!(backups.len(), 1);
    assert!(transport.directories.lock().unwrap().contains("fake://account/lifeboard/backups"));
    drop(db);
    cleanup(&path);
}

#[test]
fn 合并落地失败时本地导出的uid映射也回滚() {
    let transport = RecordingTransport::default();
    let (path, db) = temp_db("atomic-apply");
    insert_task(&db, "必须保留", 1000);
    let mut remote = empty_snapshot("remote");
    remote.tables.task = vec![json!({"uid":"invalid", "updatedAt":2000})];
    {
        let mut files = transport.files.lock().unwrap();
        files.insert("fake://root/devices.json".into(), br#"{"devices":["remote"]}"#.to_vec());
        files.insert("fake://root/devices/remote.json.gz".into(), encode_snapshot(&remote).unwrap());
    }
    assert!(run_sync(&transport, "fake://root", &db, "local", None, None).is_err());
    db.with_writer(|conn| {
        let tasks: i64 = conn.query_row("SELECT count(*) FROM task", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        let mappings: i64 = conn.query_row("SELECT count(*) FROM sync_uid", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        assert_eq!(tasks, 1);
        assert_eq!(mappings, 0, "导出、合并和落地必须同一事务提交");
        Ok(())
    }).unwrap();
    assert!(transport.writes.lock().unwrap().is_empty());
    drop(db);
    cleanup(&path);
}

