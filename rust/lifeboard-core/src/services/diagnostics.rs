//! 诊断类页面（Phase 5.11）：通知源调试与 IPC 自检。
//!
//! 对应 Kotlin `DiagnosticsService`：读原始通知流水、按应用跑一遍规则匹配测试。
//! 两条采集通道的授权状态与 IPC 后端属于平台能力，Rust Core 尚未装配，
//! 按 Kotlin 未装配分支返回 `false` / `available=false`，不伪造「已授权」。

use crate::db::Db;
use crate::services::{rule_match, rule_store};
use chrono::Local;
use serde_json::{json, Value};

/// 前端展示上限：默认最近 30 条，最多 200 条，防止一次拉全表。
const DEFAULT_RAW_LIMIT: i64 = 30;
const MAX_RAW_LIMIT: i64 = 200;

/// 通知调试与 IPC 自检入口。
pub struct DiagnosticsService<'a> {
    db: &'a Db,
}

impl<'a> DiagnosticsService<'a> {
    pub fn new(db: &'a Db) -> Self {
        Self { db }
    }

    /// `notice.debug.page`：授权状态 + 最近原始流水。
    pub fn notice_page(&self, limit: Option<i64>) -> Result<Value, String> {
        let limit = limit.unwrap_or(DEFAULT_RAW_LIMIT).clamp(1, MAX_RAW_LIMIT);
        let raws = self.db.with_writer(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT packageName,title,text,matchedSources,postedAt FROM raw_notification \
                     ORDER BY postedAt DESC LIMIT ?",
                )
                .map_err(|error| error.to_string())?;
            let rows = stmt
                .query_map([limit], |row| {
                    Ok(json!({
                        "packageName": row.get::<_, String>(0)?,
                        "title": row.get::<_, String>(1)?,
                        "text": row.get::<_, String>(2)?,
                        "matchedSources": row.get::<_, String>(3)?,
                        "postedAt": row.get::<_, i64>(4)?,
                    }))
                })
                .map_err(|error| error.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())
        })?;

        Ok(json!({
            "listenerEnabled": false,
            "accessibilityEnabled": false,
            "raws": raws,
        }))
    }

    /// `notice.raw.clear`：只清校准数据，不动今日计数。
    pub fn notice_clear_raws(&self) -> Result<bool, String> {
        self.db
            .with_writer(|conn| {
                conn.execute("DELETE FROM raw_notification", [])
                    .map_err(|error| error.to_string())?;
                Ok(())
            })
            .map(|_| true)
    }

    /// `notice.match.test`：用给定文本跑一遍该应用的启用规则，不写库。
    pub fn notice_match_test(&self, package_name: &str, content: &str) -> Result<Value, String> {
        if package_name.trim().is_empty() {
            return Ok(json!({
                "packageName": package_name,
                "content": content,
                "matchedSources": [],
                "message": "先选择要测试的应用",
            }));
        }
        let rules = rule_store::enabled_rules_by_package(self.db, package_name)?;
        if rules.is_empty() {
            return Ok(json!({
                "packageName": package_name,
                "content": content,
                "matchedSources": [],
                "message": "该应用还没有启用的规则",
            }));
        }
        let hits = rule_match::match_rules(&rules, content, Local::now().naive_local());
        let message = if hits.is_empty() {
            "没有命中：检查关键词、否定词或时段是否拦住了".to_string()
        } else {
            format!("命中 {} 条规则", hits.len())
        };
        let sources: Vec<String> = hits.into_iter().map(|hit| hit.source_name).collect();
        Ok(json!({
            "packageName": package_name,
            "content": content,
            "matchedSources": sources,
            "message": message,
        }))
    }

    /// `app.ipc.debug`：未装配 IPC 后端时明确不可用。
    pub fn ipc_debug(&self) -> Value {
        json!({ "available": false, "lines": [] })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::rule_store::{self, CaptureRule};
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-diagnostics-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Db::open(&path).expect("打开临时库失败")
    }

    fn insert_raw(db: &Db, package: &str, posted_at: i64) {
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO raw_notification(packageName,title,text,matchedSources,postedAt) \
                 VALUES (?,?,?,?,?)",
                rusqlite::params![package, "t", "b", "", posted_at],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
    }

    fn rule(package: &str) -> CaptureRule {
        CaptureRule {
            id: 0,
            package_name: package.to_string(),
            source_name: "CUSTOM_1".to_string(),
            bucket_name: "FLAG".to_string(),
            include_keywords: "打卡".to_string(),
            exclude_keywords: "失败".to_string(),
            time_regex: String::new(),
            window_start_minute: 0,
            window_end_minute: 1440,
            daily_once: true,
            enabled: true,
            created_at: 0,
            windows: "0-1440".to_string(),
            start_date: String::new(),
            end_date: String::new(),
            repeat_type: "DAILY".to_string(),
            weekday_mask: String::new(),
            anchor_day: 1,
            anchor_month: 1,
        }
    }

    #[test]
    fn 流水按时间倒序且条数受限() {
        let db = fixture();
        for index in 1..=5 {
            insert_raw(&db, &format!("p{index}"), index);
        }
        let service = DiagnosticsService::new(&db);
        let page = service.notice_page(Some(3)).unwrap();
        let raws = page["raws"].as_array().unwrap();
        assert_eq!(raws.len(), 3);
        assert_eq!(raws[0]["packageName"], "p5");
        assert_eq!(page["listenerEnabled"], false);
        assert_eq!(page["accessibilityEnabled"], false);

        // 0 与超上限都夹到合法区间（0 → 1）
        assert_eq!(
            service.notice_page(Some(0)).unwrap()["raws"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(service.notice_clear_raws().unwrap());
        assert!(service.notice_page(None).unwrap()["raws"]
            .as_array()
            .unwrap()
            .is_empty());
    }

    #[test]
    fn 匹配测试给出三类提示语() {
        let db = fixture();
        let service = DiagnosticsService::new(&db);
        assert_eq!(
            service.notice_match_test("  ", "x").unwrap()["message"],
            "先选择要测试的应用"
        );
        assert_eq!(
            service.notice_match_test("com.demo", "打卡").unwrap()["message"],
            "该应用还没有启用的规则"
        );

        rule_store::save_rule(&db, &rule("com.demo")).unwrap();
        let missed = service.notice_match_test("com.demo", "打卡失败").unwrap();
        assert_eq!(
            missed["message"],
            "没有命中：检查关键词、否定词或时段是否拦住了"
        );
        assert!(missed["matchedSources"].as_array().unwrap().is_empty());

        let hit = service.notice_match_test("com.demo", "今日打卡").unwrap();
        assert_eq!(hit["message"], "命中 1 条规则");
        assert_eq!(hit["matchedSources"][0], "CUSTOM_1");
    }

    #[test]
    fn ipc_自检未装配时明确不可用() {
        let db = fixture();
        let value = DiagnosticsService::new(&db).ipc_debug();
        assert_eq!(value["available"], false);
        assert!(value["lines"].as_array().unwrap().is_empty());
    }
}
