//! 任务、每日记录与连击的 SQL 读写（Phase 5.5）。
//!
//! 与 Kotlin `SqldelightTaskStore` + `ConditionEvaluator` 同一语义：
//! 新建任务省略自增主键列，删除任务在单事务里连带清记录与连击，
//! 判定结果写 `daily_record`（自动 `AUTO` / 手动 `MANUAL`）并维护 `streak`。

use crate::db::Db;

/// `task` 表的完整列顺序，与 `Task.sq` 的建表顺序一致。
const TASK_COLUMNS: &str = "id,title,sourceType,metricBucket,threshold,weight,remindLevel,\
windowStartMinute,windowEndMinute,enabled,windows,startDate,endDate,repeatType,weekdayMask,\
anchorDay,anchorMonth,ruleId,timeSource,doneRemindLevel,doneToastEnabled,windowOffsetMinutes";

/// 一行任务配置，字段与 `task` 表一一对应。
#[derive(Debug, Clone)]
pub struct TaskRecord {
    pub id: i64,
    pub title: String,
    pub source_type: String,
    pub metric_bucket: String,
    pub threshold: f64,
    pub weight: f64,
    pub remind_level: i64,
    pub window_start_minute: i64,
    pub window_end_minute: i64,
    pub enabled: bool,
    pub windows: String,
    pub start_date: String,
    pub end_date: String,
    pub repeat_type: String,
    pub weekday_mask: String,
    pub anchor_day: i64,
    pub anchor_month: i64,
    pub rule_id: i64,
    pub time_source: String,
    pub done_remind_level: i64,
    pub done_toast_enabled: bool,
    pub window_offset_minutes: i64,
}

fn read_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskRecord> {
    Ok(TaskRecord {
        id: row.get(0)?,
        title: row.get(1)?,
        source_type: row.get(2)?,
        metric_bucket: row.get(3)?,
        threshold: row.get(4)?,
        weight: row.get(5)?,
        remind_level: row.get(6)?,
        window_start_minute: row.get(7)?,
        window_end_minute: row.get(8)?,
        enabled: row.get::<_, i64>(9)? != 0,
        windows: row.get(10)?,
        start_date: row.get(11)?,
        end_date: row.get(12)?,
        repeat_type: row.get(13)?,
        weekday_mask: row.get(14)?,
        anchor_day: row.get(15)?,
        anchor_month: row.get(16)?,
        rule_id: row.get(17)?,
        time_source: row.get(18)?,
        done_remind_level: row.get(19)?,
        done_toast_enabled: row.get::<_, i64>(20)? != 0,
        window_offset_minutes: row.get(21)?,
    })
}

fn query_tasks(db: &Db, sql: &str) -> Result<Vec<TaskRecord>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn.prepare(sql).map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([], read_task)
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
}

/// 全部任务（含停用），按 id 升序。
pub fn list_tasks(db: &Db) -> Result<Vec<TaskRecord>, String> {
    query_tasks(
        db,
        &format!("SELECT {TASK_COLUMNS} FROM task ORDER BY id ASC"),
    )
}

/// 启用任务，按 id 升序。
pub fn list_enabled_tasks(db: &Db) -> Result<Vec<TaskRecord>, String> {
    query_tasks(
        db,
        &format!("SELECT {TASK_COLUMNS} FROM task WHERE enabled = 1 ORDER BY id ASC"),
    )
}

pub fn load_task(db: &Db, id: i64) -> Result<Option<TaskRecord>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare(&format!("SELECT {TASK_COLUMNS} FROM task WHERE id = ?"))
            .map_err(|error| error.to_string())?;
        let mut rows = stmt.query([id]).map_err(|error| error.to_string())?;
        match rows.next().map_err(|error| error.to_string())? {
            Some(row) => Ok(Some(read_task(row).map_err(|error| error.to_string())?)),
            None => Ok(None),
        }
    })
}

/// 新建或更新任务，返回任务 id。
///
/// `id == 0` 时省略主键列，让 AUTOINCREMENT 分配；显式写 0 会被真的存成 0。
pub fn save_task(db: &Db, task: &TaskRecord) -> Result<i64, String> {
    db.with_writer(|conn| {
        if task.id == 0 {
            conn.execute(
                "INSERT OR REPLACE INTO task(title,sourceType,metricBucket,threshold,weight,\
                 remindLevel,windowStartMinute,windowEndMinute,enabled,windows,startDate,endDate,\
                 repeatType,weekdayMask,anchorDay,anchorMonth,ruleId,timeSource,doneRemindLevel,\
                 doneToastEnabled,windowOffsetMinutes,updatedAt) \
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CAST(strftime('%s','now') AS INTEGER) * 1000)",
                rusqlite::params![
                    &task.title,
                    &task.source_type,
                    &task.metric_bucket,
                    task.threshold,
                    task.weight,
                    task.remind_level,
                    task.window_start_minute,
                    task.window_end_minute,
                    i64::from(task.enabled),
                    &task.windows,
                    &task.start_date,
                    &task.end_date,
                    &task.repeat_type,
                    &task.weekday_mask,
                    task.anchor_day,
                    task.anchor_month,
                    task.rule_id,
                    &task.time_source,
                    task.done_remind_level,
                    i64::from(task.done_toast_enabled),
                    task.window_offset_minutes,
                ],
            )
            .map_err(|error| error.to_string())?;
            Ok(conn.last_insert_rowid())
        } else {
            conn.execute(
                "INSERT OR REPLACE INTO task(id,title,sourceType,metricBucket,threshold,weight,\
                 remindLevel,windowStartMinute,windowEndMinute,enabled,windows,startDate,endDate,\
                 repeatType,weekdayMask,anchorDay,anchorMonth,ruleId,timeSource,doneRemindLevel,\
                 doneToastEnabled,windowOffsetMinutes,updatedAt) \
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CAST(strftime('%s','now') AS INTEGER) * 1000)",
                rusqlite::params![
                    task.id,
                    &task.title,
                    &task.source_type,
                    &task.metric_bucket,
                    task.threshold,
                    task.weight,
                    task.remind_level,
                    task.window_start_minute,
                    task.window_end_minute,
                    i64::from(task.enabled),
                    &task.windows,
                    &task.start_date,
                    &task.end_date,
                    &task.repeat_type,
                    &task.weekday_mask,
                    task.anchor_day,
                    task.anchor_month,
                    task.rule_id,
                    &task.time_source,
                    task.done_remind_level,
                    i64::from(task.done_toast_enabled),
                    task.window_offset_minutes,
                ],
            )
            .map_err(|error| error.to_string())?;
            Ok(task.id)
        }
    })
}

/// 删除任务，连带清掉当日记录与连击（单事务，避免中间态被读到）。
pub fn delete_task(db: &Db, id: i64) -> Result<(), String> {
    db.with_writer(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let deleted = tx.execute("DELETE FROM task WHERE id = ?", [id])
            .map_err(|error| error.to_string())?;
        if deleted > 0 {
            super::sync::deletion::record_uid_delete(&tx, "task", id)
                .map_err(|error| error.to_string())?;
        }
        tx.execute("DELETE FROM daily_record WHERE taskId = ?", [id])
            .map_err(|error| error.to_string())?;
        tx.execute("DELETE FROM streak WHERE taskId = ?", [id])
            .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())
    })
}

/// 启用 / 停用；任务不存在返回 `false`。
pub fn set_enabled(db: &Db, id: i64, enabled: bool) -> Result<bool, String> {
    db.with_writer(|conn| {
        let affected = conn
            .execute(
                "UPDATE task SET enabled = ?, updatedAt = CAST(strftime('%s','now') AS INTEGER) * 1000 \
                 WHERE id = ?",
                rusqlite::params![i64::from(enabled), id],
            )
            .map_err(|error| error.to_string())?;
        Ok(affected > 0)
    })
}

/// 读某源某日某量纲的采集值；没有数据返回 `None`。
pub fn metric_value(
    db: &Db,
    source_type: &str,
    date: &str,
    bucket: &str,
) -> Result<Option<f64>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare("SELECT value FROM metric WHERE sourceType = ? AND date = ? AND bucket = ?")
            .map_err(|error| error.to_string())?;
        let mut rows = stmt
            .query(rusqlite::params![source_type, date, bucket])
            .map_err(|error| error.to_string())?;
        match rows.next().map_err(|error| error.to_string())? {
            Some(row) => Ok(Some(row.get(0).map_err(|error| error.to_string())?)),
            None => Ok(None),
        }
    })
}

/// 写入每日记录；同任务同日覆盖。
pub fn save_record(
    db: &Db,
    task_id: i64,
    date: &str,
    value: f64,
    completed: bool,
    score: f64,
    origin: &str,
) -> Result<(), String> {
    db.with_writer(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO daily_record(taskId,date,value,completed,score,origin,updatedAt) \
             VALUES (?,?,?,?,?,?,CAST(strftime('%s','now') AS INTEGER) * 1000)",
            rusqlite::params![task_id, date, value, i64::from(completed), score, origin],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
}

/// 按已有判定结果维护连击，规则与 Kotlin `ConditionEvaluator.updateStreak` 一致。
pub fn refresh_streak(db: &Db, task_id: i64, date: &str, completed: bool) -> Result<(), String> {
    let yesterday = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .map(|value| (value - chrono::Duration::days(1)).to_string())
        .map_err(|error| format!("日期不合法：{error}"))?;

    db.with_writer(|conn| {
        let existing: Option<(i64, i64, Option<String>)> = {
            let mut stmt = conn
                .prepare("SELECT currentStreak,bestStreak,lastDate FROM streak WHERE taskId = ?")
                .map_err(|error| error.to_string())?;
            let mut rows = stmt.query([task_id]).map_err(|error| error.to_string())?;
            match rows.next().map_err(|error| error.to_string())? {
                Some(row) => Some((
                    row.get(0).map_err(|error| error.to_string())?,
                    row.get(1).map_err(|error| error.to_string())?,
                    row.get(2).map_err(|error| error.to_string())?,
                )),
                None => None,
            }
        };

        let (new_current, new_last_date) = if !completed {
            (0, existing.as_ref().and_then(|(_, _, last)| last.clone()))
        } else {
            match &existing {
                None => (1, Some(date.to_string())),
                Some((current, _, last)) => {
                    if last.as_deref() == Some(date) {
                        (*current, last.clone())
                    } else if last.as_deref() == Some(yesterday.as_str()) {
                        (current + 1, Some(date.to_string()))
                    } else {
                        (1, Some(date.to_string()))
                    }
                }
            }
        };
        let new_best = existing
            .as_ref()
            .map(|(_, best, _)| *best)
            .unwrap_or(0)
            .max(new_current);

        conn.execute(
            "INSERT OR REPLACE INTO streak(taskId,currentStreak,bestStreak,lastDate) \
             VALUES (?,?,?,?)",
            rusqlite::params![task_id, new_current, new_best, new_last_date],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
}

/// 趋势页用的一行判定结果。
#[derive(Debug, Clone)]
pub struct RecordRow {
    pub task_id: i64,
    pub date: String,
    pub completed: bool,
    pub score: f64,
}

/// 读取闭区间 `[from, to]` 内的全部判定记录，按日期升序。
pub fn records_in_range(db: &Db, from: &str, to: &str) -> Result<Vec<RecordRow>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT taskId,date,completed,score FROM daily_record \
                 WHERE date >= ? AND date <= ? ORDER BY date ASC",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![from, to], |row| {
                Ok(RecordRow {
                    task_id: row.get(0)?,
                    date: row.get(1)?,
                    completed: row.get::<_, i64>(2)? != 0,
                    score: row.get(3)?,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
}

/// 全部连击快照：`taskId → (当前, 最佳)`。
pub fn streaks(db: &Db) -> Result<std::collections::HashMap<i64, (i64, i64)>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare("SELECT taskId,currentStreak,bestStreak FROM streak")
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    (row.get::<_, i64>(1)?, row.get::<_, i64>(2)?),
                ))
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<std::collections::HashMap<_, _>, _>>()
            .map_err(|error| error.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-task-store-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Db::open(&path).expect("打开临时库失败")
    }

    fn sample() -> TaskRecord {
        TaskRecord {
            id: 0,
            title: "喝水".to_string(),
            source_type: "MANUAL".to_string(),
            metric_bucket: "FLAG".to_string(),
            threshold: 1.0,
            weight: 2.0,
            remind_level: 1,
            window_start_minute: 0,
            window_end_minute: 1440,
            enabled: true,
            windows: "0-1440".to_string(),
            start_date: String::new(),
            end_date: String::new(),
            repeat_type: "DAILY".to_string(),
            weekday_mask: String::new(),
            anchor_day: 1,
            anchor_month: 1,
            rule_id: 0,
            time_source: "FOLLOW_RULE".to_string(),
            done_remind_level: 0,
            done_toast_enabled: true,
            window_offset_minutes: 5,
        }
    }

    #[test]
    fn 新建任务返回自增id并可读回() {
        let db = fixture();
        let id = save_task(&db, &sample()).unwrap();
        assert!(id > 0, "新建任务应拿到自增 id，实际 {id}");

        let loaded = load_task(&db, id).unwrap().expect("任务应存在");
        assert_eq!(loaded.title, "喝水");
        assert_eq!(loaded.id, id);
        assert_eq!(loaded.threshold, 1.0);
        assert!(loaded.enabled);
        assert!(loaded.done_toast_enabled);
        assert_eq!(list_tasks(&db).unwrap().len(), 1);
        assert_eq!(list_enabled_tasks(&db).unwrap().len(), 1);
    }

    #[test]
    fn 更新任务保持原id且停用后不在启用列表() {
        let db = fixture();
        let id = save_task(&db, &sample()).unwrap();
        let mut task = load_task(&db, id).unwrap().unwrap();
        task.title = "早起".to_string();
        task.enabled = false;
        let saved = save_task(&db, &task).unwrap();
        assert_eq!(saved, id);
        assert!(list_enabled_tasks(&db).unwrap().is_empty());
        assert!(set_enabled(&db, id, true).unwrap());
        assert_eq!(list_enabled_tasks(&db).unwrap().len(), 1);
        assert!(!set_enabled(&db, 999, true).unwrap());
    }

    #[test]
    fn 删除任务同时清理记录与连击() {
        let db = fixture();
        let id = save_task(&db, &sample()).unwrap();
        save_record(&db, id, "2026-11-30", 1.0, true, 2.0, "AUTO").unwrap();
        refresh_streak(&db, id, "2026-11-30", true).unwrap();
        delete_task(&db, id).unwrap();
        assert!(load_task(&db, id).unwrap().is_none());
        let count: i64 = db
            .with_writer(|conn| {
                conn.query_row("SELECT count(*) FROM daily_record", [], |row| row.get(0))
                    .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(count, 0);
        let count: i64 = db
            .with_writer(|conn| {
                conn.query_row("SELECT count(*) FROM streak", [], |row| row.get(0))
                    .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn 采集值读取与每日记录覆盖() {
        let db = fixture();
        assert_eq!(metric_value(&db, "MANUAL", "2026-11-30", "FLAG").unwrap(), None);
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO metric(sourceType,date,bucket,value,updatedAt) VALUES ('MANUAL','2026-11-30','FLAG',3.0,0)",
                [],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            metric_value(&db, "MANUAL", "2026-11-30", "FLAG").unwrap(),
            Some(3.0)
        );

        save_record(&db, 1, "2026-11-30", 1.0, true, 2.0, "MANUAL").unwrap();
        save_record(&db, 1, "2026-11-30", 0.0, false, 0.0, "AUTO").unwrap();
        let origin: String = db
            .with_writer(|conn| {
                conn.query_row(
                    "SELECT origin FROM daily_record WHERE taskId = 1 AND date = '2026-11-30'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(origin, "AUTO");
    }

    #[test]
    fn 区间记录与连击快照按任务可读() {
        let db = fixture();
        save_record(&db, 1, "2026-11-28", 1.0, true, 2.0, "AUTO").unwrap();
        save_record(&db, 1, "2026-11-30", 1.0, false, 0.0, "AUTO").unwrap();
        save_record(&db, 2, "2026-11-29", 1.0, true, 1.0, "MANUAL").unwrap();
        save_record(&db, 1, "2026-12-05", 1.0, true, 2.0, "AUTO").unwrap();

        let rows = records_in_range(&db, "2026-11-28", "2026-11-30").unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].task_id, 1);
        assert_eq!(rows[0].date, "2026-11-28");
        assert!(rows[0].completed);
        let task_one_today = rows
            .iter()
            .find(|row| row.task_id == 1 && row.date == "2026-11-30")
            .expect("应有任务 1 的当日记录");
        assert!(!task_one_today.completed);
        assert!(rows.iter().any(|row| row.task_id == 2 && row.completed));

        refresh_streak(&db, 1, "2026-11-28", true).unwrap();
        refresh_streak(&db, 1, "2026-11-29", true).unwrap();
        let snapshot = streaks(&db).unwrap();
        assert_eq!(snapshot.get(&1), Some(&(2, 2)));
    }

    #[test]
    fn 连击按昨日与中断规则递增() {
        let db = fixture();
        refresh_streak(&db, 1, "2026-11-28", true).unwrap();
        let streak = |db: &Db| -> (i64, i64, Option<String>) {
            db.with_writer(|conn| {
                conn.query_row(
                    "SELECT currentStreak,bestStreak,lastDate FROM streak WHERE taskId = 1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap()
        };
        assert_eq!(streak(&db).0, 1);
        // 同一天重复判定不刷连击
        refresh_streak(&db, 1, "2026-11-28", true).unwrap();
        assert_eq!(streak(&db).0, 1);
        // 连续次日 +1
        refresh_streak(&db, 1, "2026-11-29", true).unwrap();
        assert_eq!(streak(&db).0, 2);
        // 中断后从 1 重来
        refresh_streak(&db, 1, "2026-12-02", true).unwrap();
        assert_eq!(streak(&db).0, 1);
        assert_eq!(streak(&db).1, 2);
        // 未达成回到 0，但保留上次达成日期
        refresh_streak(&db, 1, "2026-12-03", false).unwrap();
        assert_eq!(streak(&db).0, 0);
        assert_eq!(streak(&db).2.as_deref(), Some("2026-12-02"));
    }
}
