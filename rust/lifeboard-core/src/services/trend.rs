//! 趋势页（Phase 5.8）。
//!
//! 与 Kotlin `TrendService` 同一口径：直接复用任务、每日记录与连击三张表，
//! 不另写聚合，保证趋势页与面板卡上的分数一致。
//! 屏幕使用时长后端尚未装配，`screenTime` 恒为 `null`
//! （Kotlin 桌面端无 `ScreenTimeBackend` 时同样整块不画）。

use crate::db::Db;
use crate::services::task_store;
use chrono::{Datelike, Duration, Local, NaiveDate};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

/// 趋势区间，与 Kotlin `TrendRange` 的名称与天数一致。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrendRange {
    Week,
    Month,
}

impl TrendRange {
    /// 未知取值回落到本周：前端传脏值时用户应看到可用报表而不是错误页。
    fn parse(raw: &str) -> Self {
        match raw.trim().to_uppercase().as_str() {
            "MONTH" => TrendRange::Month,
            _ => TrendRange::Week,
        }
    }

    fn name(self) -> &'static str {
        match self {
            TrendRange::Week => "WEEK",
            TrendRange::Month => "MONTH",
        }
    }

    fn days(self) -> i64 {
        match self {
            TrendRange::Week => 7,
            TrendRange::Month => 30,
        }
    }
}

/// 本周一；「近 7 天」会让周视图在周一显示上周末的数据。
fn week_start(date: NaiveDate) -> NaiveDate {
    date - Duration::days(date.weekday().num_days_from_monday() as i64)
}

/// 趋势页读写入口。
pub struct TrendService<'a> {
    db: &'a Db,
}

impl<'a> TrendService<'a> {
    pub fn new(db: &'a Db) -> Self {
        Self { db }
    }

    /// `trend.page`。
    pub fn page(&self, range: &str) -> Result<Value, String> {
        let selected = TrendRange::parse(range);
        let today = Local::now().date_naive();
        let start = match selected {
            TrendRange::Week => week_start(today),
            TrendRange::Month => today - Duration::days(29),
        };

        let rows = task_store::records_in_range(self.db, &start.to_string(), &today.to_string())?;
        let mut by_date: BTreeMap<String, (f64, i64, i64)> = BTreeMap::new();
        for row in &rows {
            let entry = by_date.entry(row.date.clone()).or_insert((0.0, 0, 0));
            entry.0 += row.score;
            entry.1 += 1;
            if row.completed {
                entry.2 += 1;
            }
        }

        let mut daily = Vec::new();
        let mut total_score = 0.0;
        let mut completion_sum = 0.0;
        let mut perfect_days = 0;
        let mut cursor = start;
        while cursor <= today {
            let (score, count, completed) = by_date
                .get(&cursor.to_string())
                .copied()
                .unwrap_or((0.0, 0, 0));
            let completion = if count == 0 {
                0.0
            } else {
                completed as f64 / count as f64
            };
            total_score += score;
            completion_sum += completion;
            if completion >= 0.999 {
                perfect_days += 1;
            }
            daily.push(json!({
                "date": cursor.to_string(),
                "score": score,
                "completion": completion,
            }));
            cursor += Duration::days(1);
        }
        let day_count = daily.len() as f64;
        let summary = json!({
            "totalScore": total_score,
            "averageScore": if day_count == 0.0 { 0.0 } else { total_score / day_count },
            "averageCompletion": if day_count == 0.0 { 0.0 } else { completion_sum / day_count },
            "perfectDays": perfect_days,
        });

        // 分任务达成率固定看「近 N 天」（含今天），与周视图起点无关
        let history_from = today - Duration::days(selected.days() - 1);
        let history = task_store::records_in_range(
            self.db,
            &history_from.to_string(),
            &today.to_string(),
        )?;
        let mut completed_by_task: HashMap<i64, i64> = HashMap::new();
        for row in &history {
            if row.completed {
                *completed_by_task.entry(row.task_id).or_insert(0) += 1;
            }
        }
        let streaks = task_store::streaks(self.db)?;

        let mut tasks: Vec<Value> = task_store::list_tasks(self.db)?
            .into_iter()
            .map(|task| {
                let completed = completed_by_task.get(&task.id).copied().unwrap_or(0);
                let total = selected.days();
                let rate = if total <= 0 {
                    0.0
                } else {
                    completed as f64 / total as f64
                };
                let (current, best) = streaks.get(&task.id).copied().unwrap_or((0, 0));
                json!({
                    "id": task.id,
                    "title": task.title,
                    "enabled": task.enabled,
                    "completedDays": completed,
                    "totalDays": total,
                    "rate": rate,
                    "currentStreak": current,
                    "bestStreak": best,
                })
            })
            .collect();
        // 稳定降序，与 Kotlin `sortedByDescending` 一致
        tasks.sort_by(|left, right| {
            let left = left["rate"].as_f64().unwrap_or(0.0);
            let right = right["rate"].as_f64().unwrap_or(0.0);
            right
                .partial_cmp(&left)
                .unwrap_or(std::cmp::Ordering::Equal)
        });

        Ok(json!({
            "range": selected.name(),
            "summary": summary,
            "daily": daily,
            "tasks": tasks,
            "screenTime": Value::Null,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-trend-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Db::open(&path).expect("打开临时库失败")
    }

    fn seed_task(db: &Db, title: &str, weight: f64) {
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO task(title,sourceType,metricBucket,threshold,weight,remindLevel,\
                 windowStartMinute,windowEndMinute,enabled,windows,startDate,endDate,repeatType,\
                 weekdayMask,anchorDay,anchorMonth,ruleId,timeSource,doneRemindLevel,\
                 doneToastEnabled,windowOffsetMinutes,updatedAt) \
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)",
                rusqlite::params![
                    title,
                    "MANUAL",
                    "FLAG",
                    1.0,
                    weight,
                    1,
                    0,
                    1440,
                    1,
                    "0-1440",
                    "",
                    "",
                    "DAILY",
                    "",
                    1,
                    1,
                    0,
                    "FOLLOW_RULE",
                    0,
                    1,
                    5
                ],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
    }

    fn today() -> NaiveDate {
        Local::now().date_naive()
    }

    fn seed_record(db: &Db, task_id: i64, date: NaiveDate, completed: bool, score: f64) {
        task_store::save_record(db, task_id, &date.to_string(), 1.0, completed, score, "AUTO")
            .unwrap();
    }

    #[test]
    fn 空库返回铺满区间且全零() {
        let db = fixture();
        let page = TrendService::new(&db).page("WEEK").unwrap();
        assert_eq!(page["range"], "WEEK");
        assert_eq!(page["summary"]["totalScore"], 0.0);
        assert_eq!(page["summary"]["perfectDays"], 0);
        assert_eq!(page["screenTime"], Value::Null);
        let daily = page["daily"].as_array().unwrap();
        // 本周一起到今天，至少 1 天、最多 7 天
        assert!((1..=7).contains(&daily.len()));
        assert_eq!(daily.last().unwrap()["date"], today().to_string());
    }

    #[test]
    fn 每日得分与完成率按日期聚合() {
        let db = fixture();
        seed_task(&db, "A", 2.0);
        seed_task(&db, "B", 1.0);
        let date = today();
        seed_record(&db, 1, date, true, 2.0);
        seed_record(&db, 2, date, false, 0.0);

        let page = TrendService::new(&db).page("WEEK").unwrap();
        let daily = page["daily"].as_array().unwrap();
        let last = daily.last().unwrap();
        assert_eq!(last["score"], 2.0);
        assert_eq!(last["completion"], 0.5);
        assert_eq!(page["summary"]["totalScore"], 2.0);
        assert_eq!(page["summary"]["perfectDays"], 0);
    }

    #[test]
    fn 任务达成率按_rate_降序且带连击() {
        let db = fixture();
        seed_task(&db, "低", 1.0);
        seed_task(&db, "高", 1.0);
        let date = today();
        seed_record(&db, 2, date, true, 1.0);
        task_store::refresh_streak(&db, 2, &date.to_string(), true).unwrap();

        let page = TrendService::new(&db).page("WEEK").unwrap();
        let tasks = page["tasks"].as_array().unwrap();
        assert_eq!(tasks[0]["title"], "高");
        assert_eq!(tasks[0]["completedDays"], 1);
        assert_eq!(tasks[0]["totalDays"], 7);
        assert_eq!(tasks[0]["currentStreak"], 1);
        assert_eq!(tasks[1]["rate"], 0.0);
        assert_eq!(tasks[1]["enabled"], true);
    }

    #[test]
    fn 月区间铺满三十天且未知区间回落本周() {
        let db = fixture();
        let page = TrendService::new(&db).page("MONTH").unwrap();
        assert_eq!(page["range"], "MONTH");
        assert_eq!(page["daily"].as_array().unwrap().len(), 30);
        assert_eq!(page["tasks"], json!([]));

        let fallback = TrendService::new(&db).page("oops").unwrap();
        assert_eq!(fallback["range"], "WEEK");
    }
}
