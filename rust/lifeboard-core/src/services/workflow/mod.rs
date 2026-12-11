//! 任务编排：触发匹配、串行执行、运行记录与提醒。
//!
//! ## 触发语义
//!
//! - `ANY`（或）：任一触发条件满足就运行；
//! - `ALL`（且）：本轮内所有触发条件都满足过才运行，运行成功后清空本轮记录；
//! - 「且」的已满足触发持久化在 `workflow_job.satisfiedTriggers`，按自然日失效。
//!
//! ## 执行
//!
//! 多条执行严格串行：前一条失败即停止，并把原因写进运行记录。
//! 执行开始/结束各广播一次事件，供「某任务开始/结束」型触发使用；链深上限 8。
//! 同一任务已有 RUNNING 记录时拒绝再次进入，并用「超时清理」处理进程被杀留下的脏记录。

pub mod convert;
pub mod dto;
pub mod holiday;
pub mod planner;
pub mod store;

use crate::db::Db;
use crate::platform::plugin::{ActionResult, CollectOutcome, PluginHost, PluginInvoker, PluginScope};
use crate::platform::Notifier;
use crate::services::AppServices;
use convert::{action_option, empty_state, job_from_row, job_state_json, row_from_job};
use dto::*;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, MutexGuard};

/// 单次执行超过这个时长仍停在 RUNNING，视为进程中断。
const RUNNING_TIMEOUT_MS: i64 = 30 * 60 * 1000;
/// 最近运行记录条数。
const RECENT_RUNS: i64 = 30;
/// 运行记录保留天数。
const RETENTION_DAYS: i64 = 30;
/// 任务链深度上限。
const MAX_CHAIN_DEPTH: usize = 8;

const PHASE_START: &str = "START";
const PHASE_END: &str = "END";

fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 一次执行的结论；桥层据此决定 `ok` 与提示。
#[derive(Debug, Clone)]
struct RunOutcome {
    ok: bool,
    message: String,
}

impl RunOutcome {
    fn ok(message: impl Into<String>) -> Self {
        Self { ok: true, message: message.into() }
    }
    fn fail(message: impl Into<String>) -> Self {
        Self { ok: false, message: message.into() }
    }
    fn to_json(&self) -> Value {
        json!({ "ok": self.ok, "message": self.message })
    }
}

#[derive(Clone)]
pub struct WorkflowService {
    db: Arc<Db>,
    invoker: Option<Arc<dyn PluginInvoker>>,
    plugin_host: Option<Arc<dyn PluginHost>>,
    notifier: Option<Arc<dyn Notifier>>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    guard: Arc<Mutex<()>>,
}

impl WorkflowService {
    pub fn from_services(services: &AppServices) -> Self {
        Self {
            db: services.db_arc(),
            invoker: services.plugin_invoker_arc(),
            plugin_host: services.plugin_host_arc(),
            notifier: services.notifier_arc(),
            clock: Arc::new(now_millis),
            guard: Arc::new(Mutex::new(())),
        }
    }

    /// 测试用：替换时钟，避免依赖真实时间。
    #[cfg(test)]
    fn with_clock(mut self, clock: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        self.clock = Arc::new(clock);
        self
    }

    fn now(&self) -> i64 {
        (self.clock)()
    }

    fn lock(&self) -> MutexGuard<'_, ()> {
        self.guard.lock().unwrap_or_else(|error| error.into_inner())
    }

    // ================= 页面数据 =================

    pub fn page(&self) -> Value {
        self.prune_history();
        let jobs = store::list_jobs(&self.db, false)
            .unwrap_or_default()
            .into_iter()
            .map(job_from_row)
            .collect::<Vec<_>>();
        let names: std::collections::HashMap<i64, String> = jobs
            .iter()
            .map(|job| (job.id, job.name.clone()))
            .collect();
        let runs = store::recent_runs(&self.db, RECENT_RUNS)
            .unwrap_or_default()
            .into_iter()
            .map(|row| WorkflowRun {
                id: row.id,
                job_id: row.job_id,
                job_name: names.get(&row.job_id).cloned().unwrap_or_default(),
                trigger_kind: row.trigger_kind,
                started_at: row.started_at,
                finished_at: row.finished_at,
                status: row.status,
                message: row.message,
            })
            .collect::<Vec<_>>();
        let plugins = self.plugin_options();
        json!({ "jobs": jobs, "runs": runs, "plugins": plugins })
    }

    pub fn get(&self, id: i64) -> Value {
        match store::get_job(&self.db, id) {
            Ok(Some(row)) => serde_json::to_value(job_from_row(row)).unwrap_or(Value::Null),
            _ => Value::Null,
        }
    }

    fn plugin_options(&self) -> Vec<WorkflowPluginOption> {
        let Some(host) = &self.plugin_host else {
            return Vec::new();
        };
        host.refresh()
            .into_iter()
            .map(|summary| {
                let instances = host
                    .instances(&summary.plugin_id)
                    .into_iter()
                    .map(|instance| WorkflowInstanceOption {
                        instance_id: instance.instance_id,
                        label: instance.label,
                    })
                    .collect();
                WorkflowPluginOption {
                    plugin_id: summary.plugin_id,
                    display_name: summary.display_name,
                    trusted: summary.trusted,
                    instances,
                    actions: summary.actions.into_iter().map(action_option).collect(),
                }
            })
            .collect()
    }

    // ================= 增删改 =================

    pub fn save(&self, input: WorkflowJob) -> Value {
        let _guard = self.lock();
        let now = self.now();
        let mut job = input;
        job.name = job.name.trim().to_string();
        job.triggers = job
            .triggers
            .into_iter()
            .enumerate()
            .map(|(index, mut trigger)| {
                trigger.id = index as i64 + 1;
                trigger
            })
            .collect();
        job.actions.iter_mut().for_each(|action| {
            action.title = action.title.trim().to_string();
            action.plugin_id = action.plugin_id.trim().to_string();
            action.instance_id = action.instance_id.trim().to_string();
            action.action_id = action.action_id.trim().to_string();
        });

        if let Some(problem) = planner::validate(&job, now) {
            return json!({ "ok": false, "jobId": job.id, "message": problem });
        }

        let row = row_from_job(&job, "{}", now);
        match store::save_job(&self.db, &row) {
            Ok(id) => json!({ "ok": true, "jobId": id, "message": "" }),
            Err(error) => json!({ "ok": false, "jobId": 0, "message": error }),
        }
    }

    pub fn delete(&self, id: i64) -> bool {
        let _guard = self.lock();
        store::delete_job(&self.db, id).unwrap_or(false)
    }

    pub fn set_enabled(&self, id: i64, enabled: bool) -> bool {
        let _guard = self.lock();
        let Ok(Some(row)) = store::get_job(&self.db, id) else {
            return false;
        };
        if row.enabled == enabled {
            return true;
        }
        let mut job = job_from_row(row);
        job.enabled = enabled;
        let now = self.now();
        let updated = row_from_job(&job, &job_state_json(&self.db, id), now);
        store::save_job(&self.db, &updated).is_ok()
    }

    // ================= 执行入口 =================

    /// 手动运行：跳过或/且判断。
    pub fn run(&self, id: i64) -> Value {
        let _guard = self.lock();
        let Ok(Some(row)) = store::get_job(&self.db, id) else {
            return RunOutcome::fail("任务不存在").to_json();
        };
        let job = job_from_row(row);
        self.execute(&job, "MANUAL", self.now(), 0).to_json()
    }

    /// 时间触发到点。
    pub fn trigger(&self, job_id: i64, trigger_id: i64, at_millis: Option<i64>) -> Value {
        let _guard = self.lock();
        let now = at_millis.unwrap_or_else(|| self.now());
        let Ok(Some(row)) = store::get_job(&self.db, job_id) else {
            return RunOutcome::ok("任务不存在").to_json();
        };
        let job = job_from_row(row);
        if !job.enabled {
            return RunOutcome::ok("任务已停用").to_json();
        }
        let trigger = job.triggers.iter().find(|item| item.id == trigger_id).cloned();
        let Some(trigger) = trigger else {
            return RunOutcome::ok("触发条件已不存在").to_json();
        };
        if trigger.kind != TRIGGER_TIME {
            return RunOutcome::ok("不是时间触发").to_json();
        }
        self.handle_trigger(&job, trigger.id, TRIGGER_TIME, now, 0).to_json()
    }

    /// 返回每个启用时间触发的下一次闹钟。
    pub fn schedule(&self) -> Value {
        let _guard = self.lock();
        let now = self.now();
        self.prune_stale(now);
        let mut alarms = Vec::new();
        for row in store::list_jobs(&self.db, true).unwrap_or_default() {
            let job = job_from_row(row);
            // 跨天作废「且」未凑齐的 ONCE 触发，并留下失败记录
            self.refresh_state(&job, now);
            for trigger in &job.triggers {
                if trigger.kind != TRIGGER_TIME {
                    continue;
                }
                if let Some(at) = planner::next_trigger_millis(trigger, now) {
                    alarms.push(json!({
                        "jobId": job.id,
                        "triggerId": trigger.id,
                        "atMillis": at,
                    }));
                }
            }
        }
        json!({
            "alarms": alarms,
            "holidayYears": holiday::covered_years_label(),
        })
    }

    // ================= 触发状态 =================

    fn handle_trigger(
        &self,
        job: &WorkflowJob,
        trigger_id: i64,
        trigger_kind: &str,
        now: i64,
        depth: usize,
    ) -> RunOutcome {
        let mut state = self.refresh_state(job, now);
        match job.match_mode.as_str() {
            MATCH_ANY => {
                let result = self.execute(job, trigger_kind, now, depth);
                if result.ok {
                    self.write_state(job.id, &empty_state(now));
                }
                result
            }
            MATCH_ALL => {
                if !state.ids.contains(&trigger_id) {
                    state.ids.push(trigger_id);
                    self.write_state(job.id, &state);
                }
                let required: Vec<i64> = job.triggers.iter().map(|trigger| trigger.id).collect();
                if !required.iter().all(|id| state.ids.contains(id)) {
                    return RunOutcome::ok("已记录触发，等待其它条件满足");
                }
                let result = self.execute(job, trigger_kind, now, depth);
                if result.ok {
                    self.write_state(job.id, &empty_state(now));
                }
                result
            }
            _ => RunOutcome::fail("触发匹配模式不合法"),
        }
    }

    /// 读取本轮状态；跨天时作废旧状态（ONCE 未凑齐记一条失败）并写入今天。
    fn refresh_state(&self, job: &WorkflowJob, now: i64) -> SatisfiedState {
        let today = planner::today(now);
        let raw = store::get_job(&self.db, job.id)
            .ok()
            .flatten()
            .map(|row| row.satisfied_triggers)
            .unwrap_or_default();
        let state = SatisfiedState::decode(&raw).unwrap_or_default();
        if state.date == today {
            return SatisfiedState { date: today, ids: state.ids };
        }
        if !state.date.is_empty() && !state.ids.is_empty() && state.date < today {
            let has_once = job
                .triggers
                .iter()
                .any(|trigger| trigger.repeat_type == REPEAT_ONCE && state.ids.contains(&trigger.id));
            if has_once && job.match_mode == MATCH_ALL {
                let now_ms = now;
                if let Ok(run_id) = store::insert_run(&self.db, job.id, "TIME", now_ms, STATUS_FAILED) {
                    let _ = store::finish_run(
                        &self.db,
                        run_id,
                        now_ms,
                        STATUS_FAILED,
                        "等待其它触发未达成，已作废",
                    );
                }
            }
        }
        let fresh = empty_state(now);
        self.write_state(job.id, &fresh);
        fresh
    }

    fn write_state(&self, job_id: i64, state: &SatisfiedState) {
        let _ = store::update_satisfied(&self.db, job_id, &state.encode());
    }

    // ================= 执行 =================

    fn execute(&self, job: &WorkflowJob, trigger_kind: &str, now: i64, depth: usize) -> RunOutcome {
        if depth > MAX_CHAIN_DEPTH {
            return RunOutcome::fail("任务链过深，已停止");
        }
        // 并发与超时按真实时间判断：定时闹钟可能因休眠晚到很久，
        // 不能拿「计划时刻」当现在，否则会误判正在执行的任务。
        let clock_now = self.now();
        self.prune_stale(clock_now);
        let cutoff = clock_now - RUNNING_TIMEOUT_MS;
        if store::running_count(&self.db, job.id, cutoff).unwrap_or(0) > 0 {
            return RunOutcome::fail("任务正在执行中，本次跳过");
        }

        let run_id = match store::insert_run(&self.db, job.id, trigger_kind, clock_now, STATUS_RUNNING) {
            Ok(id) => id,
            Err(error) => return RunOutcome::fail(format!("写入运行记录失败：{error}")),
        };
        self.remind(job, now, job.remind_level, None, "");
        self.notify_event(job, PHASE_START, now, depth);

        let mut failure = None;
        for action in &job.actions {
            if let Some(problem) = self.run_action(action) {
                failure = Some(problem);
                break;
            }
        }

        let finished = self.now();
        let status = if failure.is_none() { STATUS_SUCCESS } else { STATUS_FAILED };
        let message = failure.clone().unwrap_or_default();
        let _ = store::finish_run(&self.db, run_id, finished, status, &message);
        self.remind(
            job,
            finished,
            job.finish_remind_level,
            Some(failure.is_none()),
            &message,
        );
        self.notify_event(job, PHASE_END, finished, depth);

        match failure {
            None => RunOutcome::ok(""),
            Some(problem) => RunOutcome::fail(problem),
        }
    }

    /// 执行一条动作；返回 `None` 表示成功，否则是给用户看的原因。
    fn run_action(&self, action: &WorkflowAction) -> Option<String> {
        if action.plugin_id.trim().is_empty() {
            return Some("执行项未选择插件".to_string());
        }
        let Some(invoker) = &self.invoker else {
            return Some("当前平台不支持插件执行".to_string());
        };
        let scope = PluginScope::new(action.plugin_id.clone(), action.instance_id.clone());
        match action.kind.as_str() {
            ACTION_ACTION => {
                if action.action_id.trim().is_empty() {
                    return Some("未选择插件动作".to_string());
                }
                let value = if action.value.trim().is_empty() {
                    None
                } else {
                    Some(action.value.as_str())
                };
                match invoker.action(&scope, &action.action_id, value) {
                    ActionResult::Done | ActionResult::ShowMessage(_) => None,
                    ActionResult::Failed(message) => Some(message),
                }
            }
            ACTION_COLLECT => match invoker.collect_now(&scope) {
                CollectOutcome::Success { .. } | CollectOutcome::NoData => None,
                CollectOutcome::NotLoggedIn => Some(format!("插件未登录：{}", action.plugin_id)),
                CollectOutcome::Failed { reason } => Some(reason),
            },
            _ => Some("执行项类型不合法".to_string()),
        }
    }

    /// 把「某任务开始/结束」广播给关联任务。
    fn notify_event(&self, source: &WorkflowJob, phase: &str, now: i64, depth: usize) {
        let target_kind = if phase == PHASE_START {
            TRIGGER_JOB_START
        } else {
            TRIGGER_JOB_END
        };
        let Ok(rows) = store::list_jobs(&self.db, true) else {
            return;
        };
        for row in rows {
            if row.id == source.id {
                continue;
            }
            let job = job_from_row(row);
            let Some(trigger) = job
                .triggers
                .iter()
                .find(|trigger| trigger.kind == target_kind && trigger.ref_job_id == source.id)
                .cloned()
            else {
                continue;
            };
            let _ = self.handle_trigger(&job, trigger.id, target_kind, now, depth + 1);
        }
    }

    fn remind(&self, job: &WorkflowJob, _at_millis: i64, level: i64, success: Option<bool>, reason: &str) {
        if level <= 0 {
            return;
        }
        let Some(notifier) = &self.notifier else {
            return;
        };
        let body = match success {
            None => format!("开始执行「{}」", job.name),
            Some(true) => format!("「{}」执行完成", job.name),
            Some(false) => format!("「{}」执行失败：{reason}", job.name),
        };
        let _ = notifier.notify("任务编排", &body, level >= 2);
    }

    // ================= 维护 =================

    fn prune_stale(&self, now: i64) {
        let _ = store::fail_stale_runs(&self.db, now - RUNNING_TIMEOUT_MS, now);
    }

    fn prune_history(&self) {
        let cutoff = self.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
        let _ = store::prune_runs(&self.db, cutoff);
    }
}

// ================= 测试 =================

#[cfg(test)]
mod tests;
