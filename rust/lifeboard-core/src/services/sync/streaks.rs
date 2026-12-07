//! 连击是每日打卡记录的派生状态；同步与恢复后按本地任务 ID 重建。

use std::collections::BTreeMap;

use chrono::NaiveDate;
use rusqlite::{params, Transaction};

use super::SyncError;

#[derive(Default)]
struct Streak {
    current: i64,
    best: i64,
    last_date: Option<NaiveDate>,
}

/// 在快照事务内重建，避免历史打卡导入后沿用旧值或恢复前的任务 ID。
/// 日期断开、未完成与历史最佳的规则与 `task_store::refresh_streak` 一致。
pub(super) fn rebuild(tx: &Transaction<'_>) -> Result<(), SyncError> {
    let mut streaks = BTreeMap::<i64, Streak>::new();
    {
        let mut statement = tx.prepare(
            "SELECT d.taskId, d.date, d.completed FROM daily_record d
             JOIN task t ON t.id = d.taskId ORDER BY d.taskId, d.date",
        )?;
        let mut records = statement.query([])?;
        while let Some(record) = records.next()? {
            let task_id = record.get::<_, i64>(0)?;
            let raw_date = record.get::<_, String>(1)?;
            let date = NaiveDate::parse_from_str(&raw_date, "%Y-%m-%d")
                .map_err(|error| SyncError::Codec(format!("打卡日期不合法：{raw_date}（{error}）")))?;
            let completed = record.get::<_, i64>(2)? != 0;
            let streak = streaks.entry(task_id).or_default();
            if completed {
                streak.current = if streak.last_date == date.pred_opt() {
                    streak.current + 1
                } else {
                    1
                };
                streak.best = streak.best.max(streak.current);
                streak.last_date = Some(date);
            } else {
                streak.current = 0;
            }
        }
    }

    // 只从仍存在的任务生成状态，整体替换也会清掉恢复前 ID 留下的孤儿连击。
    tx.execute("DELETE FROM streak", [])?;
    let mut insert = tx.prepare(
        "INSERT INTO streak(taskId,currentStreak,bestStreak,lastDate) VALUES (?,?,?,?)",
    )?;
    for (task_id, streak) in streaks {
        insert.execute(params![
            task_id,
            streak.current,
            streak.best,
            streak.last_date.map(|date| date.to_string()),
        ])?;
    }
    Ok(())
}
