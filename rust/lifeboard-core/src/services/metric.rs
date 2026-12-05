//! 指标页（Phase 5.9）。
//!
//! 与 Kotlin `MetricsService` 同一口径：原生源 + 自建源按分组展开，读数取
//! 「今天」那一行——这个页面回答的是「今天在记吗」，翻出旧数字会误导用户。
//! 插件指标注册表尚未装配，插件组为空（与 Kotlin 桌面端 `pluginMetrics()` 相同）。
//!
//! `metrics.create` 与规则页「新建数据源」落同一个 `custom_source` 表，
//! 但按 Kotlin 写当前毫秒（规则页那条链路仍写 0）。

use crate::db::Db;
use crate::services::rule_store;
use crate::services::source::{self, CustomSource, MetricBucket, SourceType};
use crate::services::task_store;
use chrono::Local;
use serde_json::{json, Value};

const GROUP_NATIVE: &str = "原生";
const GROUP_CUSTOM: &str = "自定义";

/// 指标页读写入口。
pub struct MetricService<'a> {
    db: &'a Db,
}

impl<'a> MetricService<'a> {
    pub fn new(db: &'a Db) -> Self {
        Self { db }
    }

    /// `metrics.page`。
    pub fn page(&self) -> Result<Value, String> {
        let date = Local::now().date_naive().to_string();

        let mut native_items = Vec::new();
        for source_type in SourceType::ALL {
            native_items.push(self.item(
                &date,
                source_type.name(),
                source_type.display_name(),
                source_type.default_bucket(),
            )?);
        }
        let mut custom_items = Vec::new();
        for custom in source::custom_sources(self.db)? {
            custom_items.push(self.item(
                &date,
                &custom.key(),
                &custom.display_name,
                custom.bucket,
            )?);
        }

        let mut groups = vec![json!({ "name": GROUP_NATIVE, "items": native_items })];
        if !custom_items.is_empty() {
            groups.push(json!({ "name": GROUP_CUSTOM, "items": custom_items }));
        }
        let summary = groups
            .iter()
            .map(|group| {
                format!(
                    "{} {}",
                    group["name"].as_str().unwrap_or_default(),
                    group["items"].as_array().map(Vec::len).unwrap_or(0)
                )
            })
            .collect::<Vec<_>>()
            .join(" · ");

        Ok(json!({
            "today": date,
            "summary": summary,
            "groups": groups,
        }))
    }

    /// `metrics.create`：空名拒绝；未知量纲回落 `COUNT`。
    pub fn create(&self, name: &str, bucket: &str) -> Result<bool, String> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let target = MetricBucket::from_name(&bucket.trim().to_uppercase())
            .unwrap_or(MetricBucket::Count);
        let created_at = chrono::Utc::now().timestamp_millis();
        let source = CustomSource {
            id: 0,
            display_name: trimmed.to_string(),
            bucket: target,
        };
        Ok(rule_store::insert_custom_source(self.db, &source, created_at).is_ok())
    }

    fn item(
        &self,
        date: &str,
        source_key: &str,
        display_name: &str,
        bucket: MetricBucket,
    ) -> Result<Value, String> {
        let value = task_store::metric_value(self.db, source_key, date, bucket.name())?;
        Ok(json!({
            "sourceKey": source_key,
            "metricKey": Value::Null,
            "displayName": display_name,
            "metricLabel": bucket.label(),
            "unit": bucket.unit(),
            "valueText": format_value(value, bucket.unit()),
            "hasData": value.is_some(),
        }))
    }
}

/// 整数不显示小数点；没有数据写「暂无数据」，不写 0。
fn format_value(value: Option<f64>, unit: &str) -> String {
    let Some(value) = value else {
        return "暂无数据".to_string();
    };
    let shown = if value == value.trunc() {
        format!("{}", value as i64)
    } else {
        format!("{value:.1}")
    };
    if unit.is_empty() {
        shown
    } else {
        format!("{shown} {unit}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-metric-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Db::open(&path).expect("打开临时库失败")
    }

    fn today() -> String {
        Local::now().date_naive().to_string()
    }

    fn write_metric(db: &Db, source: &str, bucket: &str, value: f64) {
        db.with_writer(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO metric(sourceType,date,bucket,value,updatedAt) VALUES (?,?,?,?,CAST(strftime('%s','now') AS INTEGER) * 1000)",
                rusqlite::params![source, today(), bucket, value],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn 原生两项且无数据时显示暂无数据() {
        let db = fixture();
        let page = MetricService::new(&db).page().unwrap();
        assert_eq!(page["today"], today());
        assert_eq!(page["summary"], "原生 2");
        let groups = page["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        let items = groups[0]["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["sourceKey"], "SCREEN_TIME");
        assert_eq!(items[0]["metricKey"], Value::Null);
        assert_eq!(items[0]["metricLabel"], "时长");
        assert_eq!(items[0]["valueText"], "暂无数据");
        assert_eq!(items[0]["hasData"], false);
    }

    #[test]
    fn 读数格式整数不带小数且带单位() {
        let db = fixture();
        write_metric(&db, "SCREEN_TIME", "DURATION_MINUTES", 96.0);
        write_metric(&db, "MANUAL", "FLAG", 1.0);
        let page = MetricService::new(&db).page().unwrap();
        let items = page["groups"][0]["items"].as_array().unwrap();
        assert_eq!(items[0]["valueText"], "96 分钟");
        assert_eq!(items[0]["hasData"], true);
        // FLAG 单位为空串，只显示数字
        assert_eq!(items[1]["valueText"], "1");
    }

    #[test]
    fn 小数保留一位且租户分组跟随自建源() {
        let db = fixture();
        assert!(MetricService::new(&db)
            .create("喝水", "count")
            .unwrap());
        write_metric(&db, "CUSTOM_1", "COUNT", 2.5);

        let page = MetricService::new(&db).page().unwrap();
        assert_eq!(page["summary"], "原生 2 · 自定义 1");
        let groups = page["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[1]["name"], "自定义");
        assert_eq!(groups[1]["items"][0]["valueText"], "2.5 次");
        assert_eq!(groups[1]["items"][0]["displayName"], "喝水");
    }

    #[test]
    fn 新建指标拒绝空名并回落未知量纲() {
        let db = fixture();
        let service = MetricService::new(&db);
        assert!(!service.create("   ", "COUNT").unwrap());
        assert!(service.create("步数", "NOPE").unwrap());

        let sources = source::custom_sources(&db).unwrap();
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].display_name, "步数");
        assert_eq!(sources[0].bucket, MetricBucket::Count);

        let created_at: i64 = db
            .with_writer(|conn| {
                conn.query_row("SELECT createdAt FROM custom_source", [], |row| row.get(0))
                    .map_err(|error| error.to_string())
            })
            .unwrap();
        assert!(created_at > 0, "指标页新建应写当前毫秒");
    }
}
