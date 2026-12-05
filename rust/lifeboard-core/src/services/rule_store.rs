//! 采集规则与自建源的 SQL 读写（Phase 5.5）。
//!
//! 与 Kotlin `SqldelightRuleStore` 同一语义：新增规则/自建源省略自增主键列；
//! `createdAt` 沿用调用方给的值（Kotlin 保存链路写 0，这里不擅自改成当前时间）。

use crate::db::Db;
use crate::services::source::CustomSource;

/// `capture_rule` 表的完整列顺序，与 `Notice.sq` 的建表顺序一致。
const RULE_COLUMNS: &str = "id,packageName,sourceName,bucketName,includeKeywords,excludeKeywords,\
timeRegex,windowStartMinute,windowEndMinute,dailyOnce,enabled,createdAt,windows,startDate,endDate,\
repeatType,weekdayMask,anchorDay,anchorMonth";

/// 一行采集规则。
#[derive(Debug, Clone)]
pub struct CaptureRule {
    pub id: i64,
    pub package_name: String,
    pub source_name: String,
    pub bucket_name: String,
    pub include_keywords: String,
    pub exclude_keywords: String,
    pub time_regex: String,
    pub window_start_minute: i64,
    pub window_end_minute: i64,
    pub daily_once: bool,
    pub enabled: bool,
    pub created_at: i64,
    pub windows: String,
    pub start_date: String,
    pub end_date: String,
    pub repeat_type: String,
    pub weekday_mask: String,
    pub anchor_day: i64,
    pub anchor_month: i64,
}

fn read_rule(row: &rusqlite::Row<'_>) -> rusqlite::Result<CaptureRule> {
    Ok(CaptureRule {
        id: row.get(0)?,
        package_name: row.get(1)?,
        source_name: row.get(2)?,
        bucket_name: row.get(3)?,
        include_keywords: row.get(4)?,
        exclude_keywords: row.get(5)?,
        time_regex: row.get(6)?,
        window_start_minute: row.get(7)?,
        window_end_minute: row.get(8)?,
        daily_once: row.get::<_, i64>(9)? != 0,
        enabled: row.get::<_, i64>(10)? != 0,
        created_at: row.get(11)?,
        windows: row.get(12)?,
        start_date: row.get(13)?,
        end_date: row.get(14)?,
        repeat_type: row.get(15)?,
        weekday_mask: row.get(16)?,
        anchor_day: row.get(17)?,
        anchor_month: row.get(18)?,
    })
}

fn query_rules(db: &Db, sql: &str) -> Result<Vec<CaptureRule>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn.prepare(sql).map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([], read_rule)
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
}

/// 全部规则，按 `createdAt` 升序。
pub fn all_rules(db: &Db) -> Result<Vec<CaptureRule>, String> {
    query_rules(
        db,
        &format!("SELECT {RULE_COLUMNS} FROM capture_rule ORDER BY createdAt ASC"),
    )
}

/// 启用规则，按 `createdAt` 升序。
pub fn enabled_rules(db: &Db) -> Result<Vec<CaptureRule>, String> {
    query_rules(
        db,
        &format!("SELECT {RULE_COLUMNS} FROM capture_rule WHERE enabled = 1 ORDER BY createdAt ASC"),
    )
}

pub fn load_rule(db: &Db, id: i64) -> Result<Option<CaptureRule>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare(&format!("SELECT {RULE_COLUMNS} FROM capture_rule WHERE id = ?"))
            .map_err(|error| error.to_string())?;
        let mut rows = stmt.query([id]).map_err(|error| error.to_string())?;
        match rows.next().map_err(|error| error.to_string())? {
            Some(row) => Ok(Some(read_rule(row).map_err(|error| error.to_string())?)),
            None => Ok(None),
        }
    })
}

/// 新建或更新规则，返回规则 id。
pub fn save_rule(db: &Db, rule: &CaptureRule) -> Result<i64, String> {
    db.with_writer(|conn| {
        if rule.id == 0 {
            conn.execute(
                "INSERT OR REPLACE INTO capture_rule(packageName,sourceName,bucketName,\
                 includeKeywords,excludeKeywords,timeRegex,windowStartMinute,windowEndMinute,\
                 dailyOnce,enabled,createdAt,windows,startDate,endDate,repeatType,weekdayMask,\
                 anchorDay,anchorMonth,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,\
                 CAST(strftime('%s','now') AS INTEGER) * 1000)",
                rusqlite::params![
                    &rule.package_name,
                    &rule.source_name,
                    &rule.bucket_name,
                    &rule.include_keywords,
                    &rule.exclude_keywords,
                    &rule.time_regex,
                    rule.window_start_minute,
                    rule.window_end_minute,
                    i64::from(rule.daily_once),
                    i64::from(rule.enabled),
                    rule.created_at,
                    &rule.windows,
                    &rule.start_date,
                    &rule.end_date,
                    &rule.repeat_type,
                    &rule.weekday_mask,
                    rule.anchor_day,
                    rule.anchor_month,
                ],
            )
            .map_err(|error| error.to_string())?;
            Ok(conn.last_insert_rowid())
        } else {
            conn.execute(
                "INSERT OR REPLACE INTO capture_rule(id,packageName,sourceName,bucketName,\
                 includeKeywords,excludeKeywords,timeRegex,windowStartMinute,windowEndMinute,\
                 dailyOnce,enabled,createdAt,windows,startDate,endDate,repeatType,weekdayMask,\
                 anchorDay,anchorMonth,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,\
                 CAST(strftime('%s','now') AS INTEGER) * 1000)",
                rusqlite::params![
                    rule.id,
                    &rule.package_name,
                    &rule.source_name,
                    &rule.bucket_name,
                    &rule.include_keywords,
                    &rule.exclude_keywords,
                    &rule.time_regex,
                    rule.window_start_minute,
                    rule.window_end_minute,
                    i64::from(rule.daily_once),
                    i64::from(rule.enabled),
                    rule.created_at,
                    &rule.windows,
                    &rule.start_date,
                    &rule.end_date,
                    &rule.repeat_type,
                    &rule.weekday_mask,
                    rule.anchor_day,
                    rule.anchor_month,
                ],
            )
            .map_err(|error| error.to_string())?;
            Ok(rule.id)
        }
    })
}

pub fn delete_rule(db: &Db, id: i64) -> Result<(), String> {
    db.with_writer(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let deleted = tx.execute("DELETE FROM capture_rule WHERE id = ?", [id])
            .map_err(|error| error.to_string())?;
        if deleted > 0 {
            super::sync::deletion::record_uid_delete(&tx, "capture_rule", id)
                .map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())
    })
}

/// 某应用的启用规则，供「匹配测试」复用采集热路径的同一查询。
pub fn enabled_rules_by_package(db: &Db, package_name: &str) -> Result<Vec<CaptureRule>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {RULE_COLUMNS} FROM capture_rule WHERE packageName = ? AND enabled = 1"
            ))
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([package_name], read_rule)
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
}

/// 新建自建源，返回自增 id。
///
/// `created_at` 由调用方给出：规则页新建源沿用 Kotlin 的 0，
/// 指标页新建指标写当前毫秒。
pub fn insert_custom_source(
    db: &Db,
    source: &CustomSource,
    created_at: i64,
) -> Result<i64, String> {
    db.with_writer(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO custom_source(displayName,bucket,createdAt,updatedAt) \
             VALUES (?,?,?,CAST(strftime('%s','now') AS INTEGER) * 1000)",
            rusqlite::params![&source.display_name, source.bucket.name(), created_at],
        )
        .map_err(|error| error.to_string())?;
        Ok(conn.last_insert_rowid())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::source::MetricBucket;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-rule-store-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Db::open(&path).expect("打开临时库失败")
    }

    fn sample() -> CaptureRule {
        CaptureRule {
            id: 0,
            package_name: "com.demo".to_string(),
            source_name: "MANUAL".to_string(),
            bucket_name: "FLAG".to_string(),
            include_keywords: "打卡".to_string(),
            exclude_keywords: String::new(),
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
    fn 规则新建更新删除与筛选() {
        let db = fixture();
        let id = save_rule(&db, &sample()).unwrap();
        assert!(id > 0);
        let mut rule = load_rule(&db, id).unwrap().unwrap();
        assert_eq!(rule.include_keywords, "打卡");
        rule.enabled = false;
        assert_eq!(save_rule(&db, &rule).unwrap(), id);
        assert!(enabled_rules(&db).unwrap().is_empty());
        assert_eq!(all_rules(&db).unwrap().len(), 1);
        delete_rule(&db, id).unwrap();
        assert!(load_rule(&db, id).unwrap().is_none());
    }

    #[test]
    fn 自建源新建返回id并写入零时间() {
        let db = fixture();
        let id = insert_custom_source(
            &db,
            &CustomSource {
                id: 0,
                display_name: "喝水".to_string(),
                bucket: MetricBucket::Count,
            },
            0,
        )
        .unwrap();
        assert!(id > 0);
        let created_at: i64 = db
            .with_writer(|conn| {
                conn.query_row(
                    "SELECT createdAt FROM custom_source WHERE id = ?",
                    [id],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(created_at, 0);
    }
}
