//! 数据集镜像删除、范围缺失与本地游标回归。

use super::*;
use super::tests::{cleanup, empty_snapshot, temp_db, ScopeSettings};
use serde_json::{json, Value};

fn row(id: &str, value: i64, at: i64) -> Value {
    json!({"providerPluginId":"com.p","providerInstanceId":"","datasetKey":"bills",
        "schemaVersion":1,"recordId":id,"timestamp":at,"payload":format!("{{\"v\":{value}}}"),
        "bytes":7,"createdAt":1,"updatedAt":at})
}

fn snapshot(ids: &[&str], at: i64) -> SyncSnapshot {
    let mut snapshot = empty_snapshot("device");
    snapshot.tables.plugin_dataset = ids.iter().map(|id| row(id, at, at)).collect();
    snapshot.tables.plugin_dataset_state = vec![json!({"providerPluginId":"com.p",
        "providerInstanceId":"","datasetKey":"bills","schemaVersion":1,"updatedAt":at})];
    snapshot
}

#[test]
fn dataset_mirror_boundary_replace与clear双向合并不会复活旧记录() {
    let base = snapshot(&["a", "b"], 100);
    for changed in [snapshot(&["c"], 200), snapshot(&[], 200)] {
        for ancestor in [&base, &empty_snapshot("first")] {
            for (local, remote) in [(&base, &changed), (&changed, &base)] {
                let (merged, _) = merge_snapshots(ancestor, local, &[remote.clone()]).unwrap();
                assert_eq!(merged.tables.plugin_dataset, changed.tables.plugin_dataset);
                assert_eq!(merged.tables.plugin_dataset_state, changed.tables.plugin_dataset_state);
                let (path, db) = temp_db("dataset-mirror-replace");
                apply_snapshot(&db, &base).unwrap();
                db.with_writer(|conn| {
                    conn.execute("UPDATE plugin_dataset_state SET lastSeq=50,cursor='local-provider-cursor'", [])
                        .map_err(|error| error.to_string())?;
                    Ok(())
                }).unwrap();
                apply_snapshot(&db, &merged).unwrap();
                let (count, last_seq, cursor) = db.with_writer(|conn| {
                    let count: i64 = conn.query_row("SELECT count(*) FROM plugin_dataset", [], |row| row.get(0)).map_err(|e| e.to_string())?;
                    let state: (i64, String) = conn.query_row("SELECT lastSeq,cursor FROM plugin_dataset_state", [], |row| Ok((row.get(0)?,row.get(1)?))).map_err(|e| e.to_string())?;
                    Ok((count, state.0, state.1))
                }).unwrap();
                assert_eq!(count as usize, changed.tables.plugin_dataset.len());
                assert_eq!(last_seq, 50 + count);
                assert_eq!(cursor, "local-provider-cursor");
                apply_snapshot(&db, &merged).unwrap();
                let settings = ScopeSettings::with_scopes("pluginDatasets");
                let exported = export_snapshot(&db, "local", Some(&settings)).unwrap();
                assert_eq!(exported.tables.plugin_dataset_state, changed.tables.plugin_dataset_state);
                assert!(exported.tables.plugin_dataset_state[0].get("cursor").is_none());
                assert!(exported.tables.plugin_dataset_state[0].get("lastSeq").is_none());
                drop(db);
                cleanup(&path);
            }
        }
    }
}

#[test]
fn 连续同步_上轮已替换或清空的数据集不会被旧设备回滚() {
    let stale = snapshot(&["old"], 100);
    for latest in [snapshot(&["new"], 200), snapshot(&[], 200)] {
        let (first, _) = merge_snapshots(&stale, &latest, &[stale.clone()]).unwrap();
        for (local, remote) in [(&first, &stale), (&stale, &first)] {
            let (next, _) = merge_snapshots(&first, local, &[remote.clone()]).unwrap();
            assert_eq!(next.tables.plugin_dataset, latest.tables.plugin_dataset);
            assert_eq!(next.tables.plugin_dataset_state, latest.tables.plugin_dataset_state);
        }
    }
}

#[test]
fn 恢复数据集后内容和新发布记录仍在原消费游标之后() {
    let (path, db) = temp_db("dataset-restore-watermark");
    apply_snapshot(&db, &snapshot(&["a", "b"], 100)).unwrap();
    let scopes = SyncScopes::parse("pluginDatasets");
    replace_snapshot(&db, &snapshot(&["restored"], 50), scopes).unwrap();
    let seq = || db.with_writer(|conn| {
        conn.query_row("SELECT seq FROM plugin_dataset", [], |row| row.get::<_, i64>(0))
            .map_err(|error| error.to_string())
    }).unwrap();
    let restored = seq();
    replace_snapshot(&db, &empty_snapshot("empty"), scopes).unwrap();
    let settings = ScopeSettings::with_scopes("pluginDatasets");
    let exported = export_snapshot(&db, "restored", Some(&settings)).unwrap();
    assert!(exported.tables.plugin_dataset_state.is_empty());
    apply_snapshot(&db, &snapshot(&["republished"], 200)).unwrap();
    let republished = seq();
    drop(db);
    cleanup(&path);
    assert!(restored > 2, "恢复的记录不能再次使用旧序号 {restored}");
    assert!(republished > restored, "恢复空快照后不能从头编号");
}

#[test]
fn dataset_mirror_boundary_缺少范围不当删除且旧快照仍可导入() {
    let base = snapshot(&["a", "b"], 100);
    let empty = empty_snapshot("scope-disabled");
    for (local, remote) in [(&base, &empty), (&empty, &base)] {
        let (merged, _) = merge_snapshots(&base, local, &[remote.clone()]).unwrap();
        assert_eq!(merged.tables.plugin_dataset, base.tables.plugin_dataset);
    }
    let mut legacy = base.clone();
    legacy.tables.plugin_dataset_state.clear();
    let (merged, _) = merge_snapshots(&empty, &empty, &[legacy]).unwrap();
    let (path, db) = temp_db("dataset-mirror-legacy");
    apply_snapshot(&db, &merged).unwrap();
    let settings = ScopeSettings::with_scopes("pluginDatasets");
    let exported = export_snapshot(&db, "local", Some(&settings)).unwrap();
    assert_eq!(exported.tables.plugin_dataset.len(), 2);
    let mut stripped = exported.clone();
    super::scopes::strip(&mut stripped, SyncScopes::default());
    assert!(stripped.tables.plugin_dataset.is_empty());
    assert!(stripped.tables.plugin_dataset_state.is_empty());
    drop(db);
    cleanup(&path);
}
