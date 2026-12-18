//! 范围关闭时的导出、备份恢复边界。

use super::*;
use super::tests::{cleanup, insert_task, temp_db, ScopeSettings};
use crate::platform::SettingsStore;

#[test]
fn scope_boundary_关闭核心范围不导出外观或沉浸配置() {
    let (path, db) = temp_db("scope-settings-disabled");
    let settings = ScopeSettings::with_scopes("pluginData");
    settings.put("custom_css", "private-css");
    crate::services::surface_config::save(
        Some(&settings),
        "com.p",
        &["http://127.0.0.1:3000".into()],
        false,
        crate::services::surface_config::BACK_MINIMIZE,
    )
    .unwrap();
    let snapshot = export_snapshot(&db, "local", Some(&settings)).unwrap();
    assert!(snapshot.settings.is_empty());
    drop(db);
    cleanup(&path);
}

#[test]
fn scope_boundary_恢复旧备份不覆盖已关闭范围的核心或设置() {
    let (a_path, a) = temp_db("scope-restore-core-a");
    let (b_path, b) = temp_db("scope-restore-core-b");
    insert_task(&a, "old-backup-task", 100);
    insert_task(&b, "current-local-task", 200);
    let a_settings = ScopeSettings::with_scopes("core");
    a_settings.put("custom_css", "old-css");
    let b_settings = ScopeSettings::with_scopes("");
    b_settings.put("custom_css", "current-css");
    let bytes = export_local(&a, "a", Some(&a_settings)).unwrap();
    import_local(&b, &bytes, Some(&b_settings)).unwrap();
    let title = b.with_writer(|conn| {
        conn.query_row("SELECT title FROM task", [], |row| row.get::<_, String>(0)).map_err(|error| error.to_string())
    }).unwrap();
    assert_eq!(title, "current-local-task");
    assert_eq!(b_settings.get("custom_css"), "current-css");
    drop((a, b));
    cleanup(&a_path);
    cleanup(&b_path);
}

#[test]
fn scope_boundary_关闭插件数据后恢复旧备份不替换现有明细() {
    let (a_path, a) = temp_db("scope-restore-raw-a");
    let (b_path, b) = temp_db("scope-restore-raw-b");
    for (db, details) in [(&a, vec!["old"]), (&b, vec!["current-a", "current-b"])] {
        db.with_writer(|conn| {
            for (seq, detail) in details.into_iter().enumerate() {
                conn.execute(
                    "INSERT INTO plugin_raw_record(pluginId,instanceId,date,metricKey,timestamp,value,detail,seq) \
                     VALUES ('com.p','','2026-12-10','bills',1,1,?,?)",
                    rusqlite::params![detail, seq as i64],
                ).map_err(|error| error.to_string())?;
            }
            Ok(())
        }).unwrap();
    }
    let enabled = ScopeSettings::with_scopes("pluginData");
    let bytes = export_local(&a, "a", Some(&enabled)).unwrap();
    let disabled = ScopeSettings::with_scopes("core");
    import_local(&b, &bytes, Some(&disabled)).unwrap();
    let count = b.with_writer(|conn| {
        conn.query_row("SELECT count(*) FROM plugin_raw_record WHERE detail LIKE 'current-%'", [], |row| row.get::<_, i64>(0))
            .map_err(|error| error.to_string())
    }).unwrap();
    assert_eq!(count, 2);
    // 直接调用替换 API 也必须执行同样的范围边界。
    let snapshot = decode_snapshot(&bytes).unwrap();
    replace_snapshot(&b, &snapshot, SyncScopes::default()).unwrap();
    let count = b.with_writer(|conn| {
        conn.query_row("SELECT count(*) FROM plugin_raw_record", [], |row| row.get::<_, i64>(0))
            .map_err(|error| error.to_string())
    }).unwrap();
    assert_eq!(count, 2);
    drop((a, b));
    cleanup(&a_path);
    cleanup(&b_path);
}
