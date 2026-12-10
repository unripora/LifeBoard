//! 数据库行与传输模型之间的转换。
//!
//! 单独一个文件，让 `mod.rs` 只保留编排流程；存储层仍只认 [`super::store`] 的行结构，
//! 不依赖 DTO。

use super::dto::{
    decode_actions, decode_triggers, encode_actions, encode_triggers, SatisfiedState,
    WorkflowActionOption, WorkflowJob,
};
use super::{planner, store};
use crate::db::Db;
use crate::platform::plugin::PluginActionInfo;

pub fn job_from_row(row: store::JobRow) -> WorkflowJob {
    WorkflowJob {
        id: row.id,
        name: row.name,
        enabled: row.enabled,
        match_mode: row.match_mode,
        triggers: decode_triggers(&row.triggers_json),
        actions: decode_actions(&row.actions_json),
        remind_level: row.remind_level,
        finish_remind_level: row.finish_remind_level,
    }
}

pub fn row_from_job(job: &WorkflowJob, satisfied: &str, updated_at: i64) -> store::JobRow {
    store::JobRow {
        id: job.id,
        name: job.name.clone(),
        enabled: job.enabled,
        match_mode: job.match_mode.clone(),
        triggers_json: encode_triggers(&job.triggers),
        actions_json: encode_actions(&job.actions),
        remind_level: job.remind_level,
        finish_remind_level: job.finish_remind_level,
        satisfied_triggers: satisfied.to_string(),
        updated_at,
    }
}

/// 读取任务当前的「且」状态；读不到时按空状态处理。
pub fn job_state_json(db: &Db, id: i64) -> String {
    store::get_job(db, id)
        .ok()
        .flatten()
        .map(|row| row.satisfied_triggers)
        .unwrap_or_else(|| "{}".to_string())
}

pub fn empty_state(now: i64) -> SatisfiedState {
    SatisfiedState { date: planner::today(now), ids: Vec::new() }
}

pub fn action_option(info: PluginActionInfo) -> WorkflowActionOption {
    WorkflowActionOption { id: info.id, name: info.name }
}
