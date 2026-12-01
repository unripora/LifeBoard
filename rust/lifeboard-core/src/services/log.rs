//! 运行日志页（Phase 5，`log.*`）。
//!
//! 与 Kotlin `LogService` 同口径：`total` 是库内总量、不随筛选变化；
//! `hasMore` 按 `offset + 本页条数 < total`；`log.clear` 同时清掉插件侧的
//! 原始条目与「查过但为空」痕迹（**不动** `metric` 与 `daily_record`）。
//!
//! 导出依赖平台的文本文件导出器，Rust Core 尚未装配，返回
//! `{ok:false, message:"当前平台不支持导出"}`——与 Kotlin 未装配分支一致。

use crate::db::Db;
use serde_json::{json, Value};

/// 单页上限（与 Kotlin `LogService.PAGE_MAX` 一致）。
pub const PAGE_MAX: i64 = 500;

pub struct LogService<'a> {
    db: &'a Db,
}

impl<'a> LogService<'a> {
    pub fn new(db: &'a Db) -> Self {
        Self { db }
    }

    /// `log.page`。
    pub fn page(
        &self,
        level: Option<&str>,
        query: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> Result<Value, String> {
        let size = limit.clamp(1, PAGE_MAX);
        let start = offset.max(0);
        let level = level.unwrap_or("").trim().to_string();
        let query = query.unwrap_or("").trim().to_string();
        self.db.with_writer(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id,level,tag,location,message,time FROM app_log \
                     WHERE (?1 = '' OR level = ?1) \
                       AND (?2 = '' OR message LIKE '%' || ?2 || '%' OR tag LIKE '%' || ?2 || '%') \
                     ORDER BY id DESC LIMIT ?3 OFFSET ?4",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(rusqlite::params![level, query, size, start], |row| {
                    Ok(json!({
                        "id": row.get::<_, i64>(0)?,
                        "level": row.get::<_, String>(1)?,
                        "tag": row.get::<_, String>(2)?,
                        "location": row.get::<_, String>(3)?,
                        "message": row.get::<_, String>(4)?,
                        "time": row.get::<_, i64>(5)?,
                    }))
                })
                .map_err(|e| e.to_string())?;
            let records: Vec<Value> = rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
            let total: i64 = conn
                .query_row("SELECT count(*) FROM app_log", [], |row| row.get(0))
                .map_err(|e| e.to_string())?;
            let has_more = start + records.len() as i64;
            let has_more = has_more < total;
            Ok(json!({
                "records": records,
                "total": total,
                "hasMore": has_more,
                // 导出器未装配：按钮不画
                "exportAvailable": false,
            }))
        })
    }

    /// `log.export`：未装配导出器。
    pub fn export(&self, _level: Option<&str>, _query: Option<&str>) -> Value {
        json!({ "ok": false, "message": "当前平台不支持导出" })
    }

    /// `log.clear`：日志 + 插件原始条目 + 「查过但为空」痕迹。
    pub fn clear(&self) -> Result<Value, String> {
        self.db.with_writer(|conn| {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM app_log", []).map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM plugin_raw_record", [])
                .map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM plugin_metric_query", [])
                .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "message": "已清空日志与插件快照" }))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-log-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        let db = Db::open(&path).unwrap();
        db.with_writer(|conn| {
            for (level, tag, message, time) in [
                ("INFO", "sync", "同步完成", 1_i64),
                ("ERROR", "http", "请求失败", 2_i64),
                ("INFO", "http", "重试成功", 3_i64),
            ] {
                conn.execute(
                    "INSERT INTO app_log(level,tag,location,message,time) VALUES (?,?,?,?,?)",
                    rusqlite::params![level, tag, "Test.kt:1", message, time],
                )
                .map_err(|e| e.to_string())?;
            }
            conn.execute(
                "INSERT INTO plugin_raw_record(pluginId,date,metricKey,timestamp,value,detail,seq) \
                 VALUES ('p','2026-11-30','STEP',1,1.0,'',0)",
                [],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO plugin_metric_query(pluginId,date,metricKey) VALUES ('p','2026-11-30','STEP')",
                [],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();
        db
    }

    #[test]
    fn 分页与筛选口径与_kotlin_一致() {
        let db = fixture();
        let service = LogService::new(&db);
        let page = service.page(None, None, 2, 0).unwrap();
        assert_eq!(page["records"].as_array().unwrap().len(), 2);
        assert_eq!(page["records"][0]["id"], 3, "最新在前");
        assert_eq!(page["total"], 3);
        assert_eq!(page["hasMore"], true);

        let filtered = service.page(Some("ERROR"), None, 50, 0).unwrap();
        assert_eq!(filtered["records"].as_array().unwrap().len(), 1);
        // total 不随筛选变化
        assert_eq!(filtered["total"], 3);

        let searched = service.page(None, Some("http"), 50, 0).unwrap();
        assert_eq!(searched["records"].as_array().unwrap().len(), 2);

        // limit 越界被夹取
        let clamped = service.page(None, None, 99999, 0).unwrap();
        assert_eq!(clamped["records"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn 清空同时清理插件痕迹但不动正式指标() {
        let db = fixture();
        let service = LogService::new(&db);
        let result = service.clear().unwrap();
        assert_eq!(result["ok"], true);
        let page = service.page(None, None, 10, 0).unwrap();
        assert_eq!(page["total"], 0);
        let remaining: i64 = db
            .with_writer(|conn| {
                conn.query_row("SELECT count(*) FROM plugin_raw_record", [], |row| row.get(0))
                    .map_err(|e| e.to_string())
            })
            .unwrap();
        assert_eq!(remaining, 0);
        let queries: i64 = db
            .with_writer(|conn| {
                conn.query_row("SELECT count(*) FROM plugin_metric_query", [], |row| row.get(0))
                    .map_err(|e| e.to_string())
            })
            .unwrap();
        assert_eq!(queries, 0);
    }

    #[test]
    fn 导出未装配时如实报不可用() {
        let db = fixture();
        let service = LogService::new(&db);
        let result = service.export(None, None);
        assert_eq!(result["ok"], false);
        assert!(result["message"].as_str().unwrap().contains("不支持"));
    }
}
