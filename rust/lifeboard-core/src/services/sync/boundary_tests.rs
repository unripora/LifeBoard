//! 原始明细整组同步与工作流跨设备引用的边界回归。

use super::*;
use super::tests::{cleanup, empty_snapshot, temp_db, ScopeSettings};
use crate::db::Db;
use serde_json::{json, Value};

fn raw(seq: i64, timestamp: i64, detail: &str) -> Value {
    json!({
        "pluginId": "com.p", "instanceId": "", "date": "2026-12-10",
        "metricKey": "bills", "timestamp": timestamp, "value": 1,
        "detail": detail, "seq": seq,
    })
}

fn query(updated_at: i64) -> Value {
    json!({
        "pluginId": "com.p", "instanceId": "", "date": "2026-12-10",
        "metricKey": "bills", "updatedAt": updated_at,
    })
}

fn seed_raw(db: &Db) {
    db.with_writer(|conn| {
        for (seq, timestamp, detail) in [(0, 100, "a"), (1, 200, "b"), (2, 300, "c")] {
            conn.execute(
                "INSERT INTO plugin_raw_record(pluginId,instanceId,date,metricKey,timestamp,value,detail,seq) \
                 VALUES ('com.p','','2026-12-10','bills',?,1,?,?)",
                rusqlite::params![timestamp, detail, seq],
            ).map_err(|error| error.to_string())?;
        }
        conn.execute(
            "INSERT INTO plugin_metric_query(pluginId,instanceId,date,metricKey) \
             VALUES ('com.p','','2026-12-10','bills')", [],
        ).map_err(|error| error.to_string())?;
        Ok(())
    }).unwrap();
}

fn raw_details(db: &Db) -> Vec<String> {
    db.with_writer(|conn| {
        let mut statement = conn.prepare("SELECT detail FROM plugin_raw_record ORDER BY seq")
            .map_err(|error| error.to_string())?;
        let values = statement.query_map([], |row| row.get(0))
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())?;
        Ok(values)
    }).unwrap()
}

#[test]
fn raw_boundary_同日多条明细重复落地不丢记录() {
    let (path, db) = temp_db("raw-boundary-apply");
    seed_raw(&db);
    let settings = ScopeSettings::with_scopes("pluginData");
    let snapshot = export_snapshot(&db, "local", Some(&settings)).unwrap();
    assert_eq!(snapshot.tables.plugin_raw_record.len(), 3);
    apply_snapshot(&db, &snapshot).unwrap();
    apply_snapshot(&db, &snapshot).unwrap();
    assert_eq!(raw_details(&db), ["a", "b", "c"]);
    drop(db);
    cleanup(&path);
}

#[test]
fn raw_boundary_空远端合并仍保留整组且双端修改不混组() {
    let empty = empty_snapshot("empty");
    let mut local = empty_snapshot("local");
    local.tables.plugin_raw_record = vec![raw(0, 100, "a"), raw(1, 200, "b")];
    local.tables.plugin_metric_query = vec![query(300)];
    let (merged, _) = merge_snapshots(&empty, &local, &[empty.clone()]).unwrap();
    assert_eq!(merged.tables.plugin_raw_record.len(), 2);

    let mut remote = empty_snapshot("remote");
    remote.tables.plugin_raw_record = vec![raw(0, 150, "remote")];
    remote.tables.plugin_metric_query = vec![query(400)];
    for (a, b) in [(&local, &remote), (&remote, &local)] {
        let (merged, _) = merge_snapshots(&empty, a, &[b.clone()]).unwrap();
        assert_eq!(merged.tables.plugin_raw_record, remote.tables.plugin_raw_record);
    }
}

#[test]
fn raw_boundary_单端删除部分明细不会由未修改端补回() {
    let mut base = empty_snapshot("base");
    base.tables.plugin_raw_record = vec![raw(0, 100, "a"), raw(1, 200, "b")];
    base.tables.plugin_metric_query = vec![query(300)];
    let mut changed = base.clone();
    changed.tables.plugin_raw_record.pop();
    for (local, remote) in [(&changed, &base), (&base, &changed)] {
        let (merged, _) = merge_snapshots(&base, local, &[remote.clone()]).unwrap();
        assert_eq!(merged.tables.plugin_raw_record, changed.tables.plugin_raw_record);
    }
}

#[test]
fn raw_boundary_查询成功的空组可以删除旧明细且落地不复活() {
    let mut base = empty_snapshot("base");
    base.tables.plugin_raw_record = vec![raw(0, 100, "a"), raw(1, 200, "b")];
    base.tables.plugin_metric_query = vec![query(300)];
    let mut cleared = base.clone();
    cleared.tables.plugin_raw_record.clear();
    cleared.tables.plugin_metric_query = vec![query(400)];
    for ancestor in [&base, &empty_snapshot("first-sync")] {
        for (local, remote) in [(&cleared, &base), (&base, &cleared)] {
            let (merged, _) = merge_snapshots(ancestor, local, &[remote.clone()]).unwrap();
            assert!(merged.tables.plugin_raw_record.is_empty());
            assert_eq!(merged.tables.plugin_metric_query.len(), 1);
            let (path, db) = temp_db("raw-boundary-clear");
            seed_raw(&db);
            apply_snapshot(&db, &merged).unwrap();
            assert!(raw_details(&db).is_empty());
            drop(db);
            cleanup(&path);
        }
    }
}

#[test]
fn 连续同步_成功清空明细后不会再次采纳离线旧组() {
    let mut stale = empty_snapshot("stale");
    stale.tables.plugin_raw_record = vec![raw(0, 100, "old")];
    stale.tables.plugin_metric_query = vec![query(300)];
    let mut cleared = empty_snapshot("local");
    cleared.tables.plugin_metric_query = vec![query(400)];
    let (first, _) = merge_snapshots(&stale, &cleared, &[stale.clone()]).unwrap();
    let (next, _) = merge_snapshots(&first, &first, &[stale.clone()]).unwrap();
    assert!(next.tables.plugin_raw_record.is_empty());
    stale.tables.plugin_metric_query = vec![query(500)];
    let (fresh, _) = merge_snapshots(&first, &first, &[stale]).unwrap();
    assert_eq!(fresh.tables.plugin_raw_record.len(), 1);
}

fn insert_job(db: &Db, name: &str, reference: Option<i64>) -> i64 {
    let triggers = match reference {
        Some(id) => json!([{"id":1,"type":"JOB_END","refJobId":id}]),
        None => json!([{"id":1,"type":"TIME","timeMinute":480,"repeatType":"DAILY"}]),
    };
    crate::services::workflow::store::save_job(db, &crate::services::workflow::store::JobRow {
        id: 0, name: name.into(), enabled: true, match_mode: "ANY".into(),
        triggers_json: triggers.to_string(), actions_json: "[]".into(),
        remind_level: 0, finish_remind_level: 0, satisfied_triggers: "{}".into(), updated_at: 100,
    }).unwrap()
}

fn job_by_name(db: &Db, name: &str) -> crate::services::workflow::store::JobRow {
    crate::services::workflow::store::list_jobs(db, false).unwrap().into_iter()
        .find(|row| row.name == name).unwrap()
}

fn reference(db: &Db, name: &str) -> i64 {
    let triggers: Value = serde_json::from_str(&job_by_name(db, name).triggers_json).unwrap();
    triggers[0]["refJobId"].as_i64().unwrap()
}

#[test]
fn workflow_ref_boundary_跨设备本地id不同仍绑定原任务() {
    let (a_path, a) = temp_db("workflow-ref-a");
    let (b_path, b) = temp_db("workflow-ref-b");
    let source = insert_job(&a, "source", None);
    insert_job(&a, "dependent", Some(source));
    let unrelated = insert_job(&b, "unrelated", None);
    assert_eq!(source, unrelated, "复现要求两设备本地 id 碰撞");
    let mut snapshot = export_snapshot(&a, "a", None).unwrap();
    snapshot.tables.workflow_job.reverse();
    apply_snapshot(&b, &snapshot).unwrap();
    let actual_source = job_by_name(&b, "source").id;
    assert_ne!(actual_source, source);
    assert_eq!(reference(&b, "dependent"), actual_source);
    let exported = export_snapshot(&b, "b", None).unwrap();
    let trigger: Value = serde_json::from_str(exported.tables.workflow_job.iter()
        .find(|row| row["name"] == "dependent").unwrap()["triggersJson"].as_str().unwrap()).unwrap();
    assert_eq!(trigger[0]["refJobId"], 0, "本地 id 不应留在可同步字段里");
    assert!(trigger[0]["refJobUid"].as_str().is_some_and(|uid| !uid.is_empty()));
    drop((a, b));
    cleanup(&a_path);
    cleanup(&b_path);
}

#[test]
fn workflow_ref_boundary_旧快照仅从自身的id_uid映射恢复引用() {
    let (a_path, a) = temp_db("workflow-ref-legacy-a");
    let (b_path, b) = temp_db("workflow-ref-legacy-b");
    let source = insert_job(&a, "source", None);
    insert_job(&a, "dependent", Some(source));
    insert_job(&b, "unrelated", None);
    let mut snapshot = export_snapshot(&a, "a", None).unwrap();
    for row in &mut snapshot.tables.workflow_job {
        if row["name"] == "dependent" {
            row["triggersJson"] = json!(json!([{"id":1,"type":"JOB_END","refJobId":source}]).to_string());
        }
    }
    let decoded = decode_snapshot(&encode_snapshot(&snapshot).unwrap()).unwrap();
    let empty = empty_snapshot("empty");
    let (merged, _) = merge_snapshots(&empty, &empty, &[decoded]).unwrap();
    apply_snapshot(&b, &merged).unwrap();
    assert_eq!(reference(&b, "dependent"), job_by_name(&b, "source").id);
    assert_ne!(reference(&b, "dependent"), source);
    drop((a, b));
    cleanup(&a_path);
    cleanup(&b_path);
}

#[test]
fn workflow_ref_boundary_未知引用不会绑定本地同id任务() {
    let (a_path, a) = temp_db("workflow-ref-missing-a");
    let (b_path, b) = temp_db("workflow-ref-missing-b");
    insert_job(&a, "dependent", Some(99));
    b.with_writer(|conn| {
        conn.execute(
            "INSERT INTO workflow_job(id,name,enabled,matchMode,triggersJson,actionsJson,remindLevel,finishRemindLevel,satisfiedTriggers,updatedAt) \
             VALUES (99,'unrelated',1,'ANY','[]','[]',0,0,'{}',100)", [],
        ).map_err(|error| error.to_string())?;
        Ok(())
    }).unwrap();
    let snapshot = export_snapshot(&a, "a", None).unwrap();
    apply_snapshot(&b, &snapshot).unwrap();
    assert_eq!(reference(&b, "dependent"), 0);
    drop((a, b));
    cleanup(&a_path);
    cleanup(&b_path);
}

#[test]
fn workflow_ref_boundary_已删除uid映射不还原为死掉的本地id() {
    let (a_path, a) = temp_db("workflow-ref-deleted-a");
    let (b_path, b) = temp_db("workflow-ref-deleted-b");
    let source = insert_job(&a, "source", None);
    insert_job(&a, "dependent", Some(source));
    let first = export_snapshot(&a, "a", None).unwrap();
    apply_snapshot(&b, &first).unwrap();
    assert!(crate::services::workflow::store::delete_job(&a, source).unwrap());
    let deleted = export_snapshot(&a, "a", None).unwrap();
    let (merged, _) = merge_snapshots(&first, &first, &[deleted]).unwrap();
    apply_snapshot(&b, &merged).unwrap();
    assert_eq!(reference(&b, "dependent"), 0);
    drop((a, b));
    cleanup(&a_path);
    cleanup(&b_path);
}
