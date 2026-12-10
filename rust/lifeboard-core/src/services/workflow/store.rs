//! 任务编排的数据库读写。
//!
//! 存储层只做行读写，不解释触发与执行语义；解析交给 [`super::dto`] 与
//! [`super::planner`]。删除会连带运行记录，并登记同步墓碑，避免其它设备复活。

use crate::db::Db;
use rusqlite::{params, OptionalExtension};

/// `workflow_job` 的一行。
#[derive(Debug, Clone)]
pub struct JobRow {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    pub match_mode: String,
    pub triggers_json: String,
    pub actions_json: String,
    pub remind_level: i64,
    pub finish_remind_level: i64,
    pub satisfied_triggers: String,
    pub updated_at: i64,
}

/// `workflow_run` 的一行。
#[derive(Debug, Clone)]
pub struct RunRow {
    pub id: i64,
    pub job_id: i64,
    pub trigger_kind: String,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub status: String,
    pub message: String,
}

const JOB_COLUMNS: &str = "id, name, enabled, matchMode, triggersJson, actionsJson, \
                           remindLevel, finishRemindLevel, satisfiedTriggers, updatedAt";

pub fn list_jobs(db: &Db, enabled_only: bool) -> Result<Vec<JobRow>, String> {
    let sql = if enabled_only {
        format!("SELECT {JOB_COLUMNS} FROM workflow_job WHERE enabled = 1 ORDER BY id ASC")
    } else {
        format!("SELECT {JOB_COLUMNS} FROM workflow_job ORDER BY id ASC")
    };
    db.with_writer(|conn| {
        let mut statement = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], map_job)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    })
}

pub fn get_job(db: &Db, id: i64) -> Result<Option<JobRow>, String> {
    db.with_writer(|conn| {
        conn.query_row(
            &format!("SELECT {JOB_COLUMNS} FROM workflow_job WHERE id = ?"),
            [id],
            map_job,
        )
        .optional()
        .map_err(|e| e.to_string())
    })
}

pub fn save_job(db: &Db, row: &JobRow) -> Result<i64, String> {
    db.with_writer(|conn| {
        if row.id == 0 {
            conn.execute(
                "INSERT INTO workflow_job(
                    name, enabled, matchMode, triggersJson, actionsJson,
                    remindLevel, finishRemindLevel, satisfiedTriggers, updatedAt
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    row.name,
                    row.enabled,
                    row.match_mode,
                    row.triggers_json,
                    row.actions_json,
                    row.remind_level,
                    row.finish_remind_level,
                    row.satisfied_triggers,
                    row.updated_at,
                ],
            )
            .map_err(|e| e.to_string())?;
            Ok(conn.last_insert_rowid())
        } else {
            conn.execute(
                "INSERT OR REPLACE INTO workflow_job(
                    id, name, enabled, matchMode, triggersJson, actionsJson,
                    remindLevel, finishRemindLevel, satisfiedTriggers, updatedAt
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    row.id,
                    row.name,
                    row.enabled,
                    row.match_mode,
                    row.triggers_json,
                    row.actions_json,
                    row.remind_level,
                    row.finish_remind_level,
                    row.satisfied_triggers,
                    row.updated_at,
                ],
            )
            .map_err(|e| e.to_string())?;
            Ok(row.id)
        }
    })
}

pub fn delete_job(db: &Db, id: i64) -> Result<bool, String> {
    db.with_writer(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM workflow_run WHERE jobId = ?", [id])
            .map_err(|e| e.to_string())?;
        let deleted = tx
            .execute("DELETE FROM workflow_job WHERE id = ?", [id])
            .map_err(|e| e.to_string())?;
        if deleted > 0 {
            crate::services::sync::deletion::record_uid_delete(&tx, "workflow_job", id)
                .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(deleted > 0)
    })
}

pub fn update_satisfied(db: &Db, id: i64, raw: &str) -> Result<(), String> {
    db.with_writer(|conn| {
        conn.execute(
            "UPDATE workflow_job SET satisfiedTriggers = ? WHERE id = ?",
            params![raw, id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
}

pub fn insert_run(
    db: &Db,
    job_id: i64,
    trigger_kind: &str,
    started_at: i64,
    status: &str,
) -> Result<i64, String> {
    db.with_writer(|conn| {
        conn.execute(
            "INSERT INTO workflow_run(jobId, triggerKind, startedAt, finishedAt, status, message)
             VALUES (?, ?, ?, NULL, ?, '')",
            params![job_id, trigger_kind, started_at, status],
        )
        .map_err(|e| e.to_string())?;
        Ok(conn.last_insert_rowid())
    })
}

pub fn finish_run(
    db: &Db,
    id: i64,
    finished_at: i64,
    status: &str,
    message: &str,
) -> Result<(), String> {
    db.with_writer(|conn| {
        conn.execute(
            "UPDATE workflow_run SET finishedAt = ?, status = ?, message = ? WHERE id = ?",
            params![finished_at, status, message, id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
}

pub fn recent_runs(db: &Db, limit: i64) -> Result<Vec<RunRow>, String> {
    db.with_writer(|conn| {
        let mut statement = conn
            .prepare(
                "SELECT id, jobId, triggerKind, startedAt, finishedAt, status, message
                 FROM workflow_run ORDER BY startedAt DESC LIMIT ?",
            )
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([limit], map_run)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    })
}

/// 清理早于给定时刻的运行记录。
pub fn prune_runs(db: &Db, before: i64) -> Result<(), String> {
    db.with_writer(|conn| {
        conn.execute("DELETE FROM workflow_run WHERE startedAt < ?", [before])
            .map_err(|e| e.to_string())?;
        Ok(())
    })
}

/// 某任务在 `after` 之后是否已有执行中的记录，用于跨进程并发保护。
pub fn running_count(db: &Db, job_id: i64, after: i64) -> Result<i64, String> {
    db.with_writer(|conn| {
        conn.query_row(
            "SELECT COUNT(*) FROM workflow_run
             WHERE jobId = ? AND status = 'RUNNING' AND startedAt >= ?",
            params![job_id, after],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())
    })
}

/// 把超时的 RUNNING 记录标记为失败，返回处理条数。
///
/// 进程在动作中途被杀时，记录会永远停在 RUNNING，导致后续触发被并发保护挡住。
pub fn fail_stale_runs(db: &Db, cutoff: i64, now: i64) -> Result<usize, String> {
    db.with_writer(|conn| {
        let changed = conn
            .execute(
                "UPDATE workflow_run
                 SET finishedAt = ?, status = 'FAILED', message = '执行超时或进程中断，已标记失败'
                 WHERE status = 'RUNNING' AND startedAt < ?",
                params![now, cutoff],
            )
            .map_err(|e| e.to_string())?;
        Ok(changed)
    })
}

fn map_job(row: &rusqlite::Row<'_>) -> rusqlite::Result<JobRow> {
    Ok(JobRow {
        id: row.get(0)?,
        name: row.get(1)?,
        enabled: row.get::<_, i64>(2)? != 0,
        match_mode: row.get(3)?,
        triggers_json: row.get(4)?,
        actions_json: row.get(5)?,
        remind_level: row.get(6)?,
        finish_remind_level: row.get(7)?,
        satisfied_triggers: row.get(8)?,
        updated_at: row.get(9)?,
    })
}

fn map_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<RunRow> {
    Ok(RunRow {
        id: row.get(0)?,
        job_id: row.get(1)?,
        trigger_kind: row.get(2)?,
        started_at: row.get(3)?,
        finished_at: row.get(4)?,
        status: row.get(5)?,
        message: row.get(6)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_db() -> (Db, PathBuf) {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "lifeboard_workflow_{}_{}_{nanos}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        (Db::open(&path).unwrap(), path)
    }

    fn row(name: &str) -> JobRow {
        JobRow {
            id: 0,
            name: name.to_string(),
            enabled: true,
            match_mode: "ANY".to_string(),
            triggers_json: "[]".to_string(),
            actions_json: "[]".to_string(),
            remind_level: 1,
            finish_remind_level: 0,
            satisfied_triggers: "{}".to_string(),
            updated_at: 1,
        }
    }

    #[test]
    fn 任务与运行记录可以写入读取与删除() {
        let (db, path) = temp_db();
        let id = save_job(&db, &row("每天同步")).unwrap();
        assert!(id > 0);
        let loaded = get_job(&db, id).unwrap().unwrap();
        assert_eq!(loaded.name, "每天同步");

        let run = insert_run(&db, id, "TIME", 100, "RUNNING").unwrap();
        finish_run(&db, run, 200, "SUCCESS", "").unwrap();
        let runs = recent_runs(&db, 10).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "SUCCESS");

        assert!(delete_job(&db, id).unwrap());
        assert!(get_job(&db, id).unwrap().is_none());
        assert!(recent_runs(&db, 10).unwrap().is_empty());
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn 超时的执行中记录会被标记失败() {
        let (db, path) = temp_db();
        let id = save_job(&db, &row("长任务")).unwrap();
        insert_run(&db, id, "TIME", 100, "RUNNING").unwrap();
        assert_eq!(running_count(&db, id, 0).unwrap(), 1);
        assert_eq!(fail_stale_runs(&db, 150, 300).unwrap(), 1);
        assert_eq!(running_count(&db, id, 0).unwrap(), 0);
        drop(db);
        let _ = std::fs::remove_file(path);
    }
}
