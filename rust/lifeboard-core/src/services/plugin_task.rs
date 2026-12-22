//! 宿主驱动的插件后台任务。
//!
//! 插件在动作里调用 `ctx.task.run(...)` 后立即返回；宿主另起线程，按批调用
//! 插件导出的 `taskStep(request)`，批次之间释放插件线程（与 [`super::backfill`]
//! 同构），进度登记到 [`super::background`] 的任务环，取消在批次边界生效。
//!
//! ## 不变量
//!
//! - 任务键是 `(pluginId, instanceId)`；同一实例同时只允许 1 个运行中任务；
//! - 运行期间持有租约（[`is_scope_running`]），生命周期操作据此拒绝卸载/停用；
//! - 游标以插件落盘值为准，`taskStep` 返回的 `cursor` 只做本次透传；
//! - 取消只置标志，宿主不再调用下一批，不跨线程中断正在执行的一批。
//!
//! ## 硬超时
//!
//! 当前端无法中断卡在 HTTP 的批次（QuickJS 调用是同步的），因此这里只按
//! 「插件自己遵守 `budgetMs`」推进；单批超时的强制结束留给各端运行时
//! （桌面 `call_with_deadline` 会作废该代实例）。契约降级为「预算 + 超时告警」，
//! 不承诺强制中断——与 M0.9 的结论一致。

use crate::platform::plugin::{
    PluginInvoker, PluginScope, PluginTaskRunRequest, PluginTaskStatus, PluginTaskStepRequest,
};
use crate::services::background;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

/// 批次之间的让出间隔：给排队的详情页/列表调用插队的机会。
pub const YIELD_INTERVAL: Duration = Duration::from_millis(80);

/// 单个任务最多推进的批次数，防止插件既不完成也不失败导致死循环。
const MAX_STEPS: usize = 100_000;

/// 任务状态最多保留的条数（只保留最近的运行中与已完成）。
const MAX_STATUSES: usize = 100;

pub(crate) struct TaskPlan {
    pub(crate) id: i64,
    pub(crate) kind: String,
    pub(crate) cursor: String,
    pub(crate) total: Option<i64>,
    pub(crate) unit: Option<String>,
    pub(crate) budget_ms: u32,
}

/// 一次任务的结束摘要。
pub struct TaskSummary {
    pub detail: String,
    pub error: Option<String>,
}

fn running() -> &'static Mutex<HashMap<String, i64>> {
    static INSTANCE: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    INSTANCE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn statuses() -> &'static Mutex<HashMap<i64, PluginTaskStatus>> {
    static INSTANCE: OnceLock<Mutex<HashMap<i64, PluginTaskStatus>>> = OnceLock::new();
    INSTANCE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock<T>(value: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    value.lock().unwrap_or_else(|error| error.into_inner())
}

/// 占用某个实例的运行名额。返回 `false` 表示已有任务在跑。
fn acquire(scope_key: &str, task_id: i64) -> bool {
    let mut map = lock(running());
    if map.contains_key(scope_key) {
        return false;
    }
    map.insert(scope_key.to_string(), task_id);
    true
}

fn release(scope_key: &str, task_id: i64) {
    let mut map = lock(running());
    if map.get(scope_key).copied() == Some(task_id) {
        map.remove(scope_key);
    }
}

fn publish_status(status: PluginTaskStatus) {
    let mut map = lock(statuses());
    map.insert(status.id, status);
    if map.len() > MAX_STATUSES {
        // HashMap 无顺序，按任务 id 近似「最旧」；只清已完成项，不碰运行中
        let mut finished: Vec<i64> = map
            .values()
            .filter(|item| !item.running)
            .map(|item| item.id)
            .collect();
        finished.sort_unstable();
        let drop_count = map.len().saturating_sub(MAX_STATUSES);
        for id in finished.into_iter().take(drop_count) {
            map.remove(&id);
        }
    }
}

/// 查询任务状态；未登记返回 `None`。
pub fn status(id: i64) -> Option<PluginTaskStatus> {
    lock(statuses()).get(&id).cloned()
}

/// 该实例是否有运行中的任务（生命周期操作据此拒绝卸载/停用）。
pub fn is_scope_running(scope: &PluginScope) -> bool {
    lock(running()).contains_key(&scope.key())
}

/// 该插件任一实例是否有运行中的任务。
pub fn is_plugin_running(plugin_id: &str) -> bool {
    lock(running())
        .keys()
        .any(|key| key.split('#').next() == Some(plugin_id))
}

/// 请求取消某个实例的任务；返回 `false` 表示没有运行中的任务。
pub fn cancel_scope(scope: &PluginScope) -> bool {
    let id = lock(running()).get(&scope.key()).copied();
    match id {
        Some(id) => background::global().cancel(id),
        None => false,
    }
}

/// 请求取消某插件的全部实例任务。
pub fn cancel_plugin(plugin_id: &str) -> usize {
    let ids: Vec<i64> = lock(running())
        .iter()
        .filter(|(key, _)| key.split('#').next() == Some(plugin_id))
        .map(|(_, id)| *id)
        .collect();
    ids.into_iter()
        .filter(|id| background::global().cancel(*id))
        .count()
}

/// 启动一个宿主驱动任务，立即返回任务 id。
pub fn start(
    invoker: Arc<dyn PluginInvoker>,
    scope: &PluginScope,
    request: &PluginTaskRunRequest,
) -> Result<i64, String> {
    if !invoker.supports_task_step() {
        return Err("当前端不支持插件后台任务".to_string());
    }
    let plugin_id = scope.plugin_id.clone();
    let scope_key = scope.key();
    let handle = background::global().start(&request.title, &format!("{plugin_id} 准备中"));
    let id = handle.id;
    if !acquire(&scope_key, id) {
        background::global().finish(id, Some("已有任务运行中"), Some("该实例已有任务运行中".to_string()));
        return Err("该实例已有任务运行中".to_string());
    }

    let plan = TaskPlan {
        id,
        kind: request.kind.clone(),
        cursor: request.cursor.clone().unwrap_or_default(),
        total: request.total,
        unit: request.unit.clone(),
        budget_ms: request.budget_ms,
    };
    publish_status(PluginTaskStatus {
        id,
        running: true,
        done: 0,
        total: plan.total,
        message: None,
        failed: false,
        cancelled: false,
    });

    let cancel = handle.cancel.clone();
    let thread_scope = scope.clone();
    let thread_key = scope_key.clone();
    let spawned = std::thread::Builder::new()
        .name(format!("plugin-task-{plugin_id}"))
        .spawn(move || {
            invoker.task_started(&thread_scope, id);
            let summary = run_task(
                invoker.as_ref(),
                &thread_scope,
                &plan,
                &cancel,
                |detail| background::global().progress(id, detail),
                || std::thread::sleep(YIELD_INTERVAL),
            );
            invoker.task_finished(&thread_scope, id);
            background::global()
                .finish(id, Some(&summary.detail), summary.error.clone());
            release(&thread_key, id);
        });

    if let Err(error) = spawned {
        release(&scope_key, id);
        background::global().finish(
            id,
            Some("启动任务线程失败"),
            Some(error.to_string()),
        );
        return Err(format!("启动任务线程失败：{error}"));
    }
    Ok(id)
}

fn progress_text(done: i64, total: Option<i64>, unit: &str, message: Option<&str>) -> String {
    let mut text = match total {
        Some(total) => format!("已处理 {done} / {total}{unit}"),
        None => format!("已处理 {done}{unit}"),
    };
    if let Some(message) = message.map(str::trim).filter(|value| !value.is_empty()) {
        text.push_str(" · ");
        text.push_str(message);
    }
    text
}

/// 按批推进直到完成/失败/取消。测试直接调用它，无需起线程。
pub(crate) fn run_task(
    invoker: &dyn PluginInvoker,
    scope: &PluginScope,
    plan: &TaskPlan,
    cancel: &AtomicBool,
    mut report: impl FnMut(&str),
    mut yield_fn: impl FnMut(),
) -> TaskSummary {
    let unit = plan.unit.clone().unwrap_or_default();
    let mut done = 0i64;
    let mut cursor = plan.cursor.clone();

    for _ in 0..MAX_STEPS {
        if cancel.load(Ordering::SeqCst) {
            let detail = format!("已取消（{done}）");
            publish_status(PluginTaskStatus {
                id: plan.id,
                running: false,
                done,
                total: plan.total,
                message: Some("已取消".to_string()),
                failed: false,
                cancelled: true,
            });
            return TaskSummary { detail, error: None };
        }

        let request = PluginTaskStepRequest {
            task_id: plan.id,
            kind: plan.kind.clone(),
            cursor: cursor.clone(),
            done,
            total: plan.total,
            budget_ms: plan.budget_ms,
        };
        match invoker.task_step(scope, &request) {
            Ok(step) => {
                if let Some(next) = step.cursor {
                    cursor = next;
                }
                if let Some(value) = step.done {
                    done = value;
                }
                let detail = progress_text(done, plan.total, &unit, step.message.as_deref());
                publish_status(PluginTaskStatus {
                    id: plan.id,
                    running: !(step.finished || step.failed),
                    done,
                    total: plan.total,
                    message: step.message.clone(),
                    failed: step.failed,
                    cancelled: false,
                });
                report(&detail);

                if step.failed {
                    return TaskSummary {
                        detail,
                        error: Some(step.message.unwrap_or_else(|| "任务执行失败".to_string())),
                    };
                }
                if step.finished {
                    return TaskSummary { detail, error: None };
                }
                yield_fn();
            }
            Err(error) => {
                publish_status(PluginTaskStatus {
                    id: plan.id,
                    running: false,
                    done,
                    total: plan.total,
                    message: Some(error.clone()),
                    failed: true,
                    cancelled: false,
                });
                let detail = format!("失败：{error}");
                report(&detail);
                return TaskSummary { detail, error: Some(error) };
            }
        }
    }

    let detail = format!("批次数超过上限（{done}）");
    publish_status(PluginTaskStatus {
        id: plan.id,
        running: false,
        done,
        total: plan.total,
        message: Some(detail.clone()),
        failed: true,
        cancelled: false,
    });
    TaskSummary {
        detail,
        error: Some("任务批次超过上限".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::plugin::{
        ActionResult, AuthState, CollectOutcome, LoginResult, PluginHealth, PluginTaskStepResult,
    };
    use std::collections::VecDeque;

    struct FakeInvoker {
        steps: Mutex<VecDeque<Result<PluginTaskStepResult, String>>>,
        calls: Mutex<Vec<PluginTaskStepRequest>>,
    }

    impl FakeInvoker {
        fn new(steps: Vec<Result<PluginTaskStepResult, String>>) -> Self {
            Self {
                steps: Mutex::new(steps.into()),
                calls: Mutex::new(Vec::new()),
            }
        }

        fn call_count(&self) -> usize {
            lock(&self.calls).len()
        }
    }

    impl PluginInvoker for FakeInvoker {
        fn health(&self, _scope: &PluginScope) -> Option<PluginHealth> {
            None
        }
        fn auth_state(&self, _scope: &PluginScope) -> Option<AuthState> {
            None
        }
        fn detail_ui(&self, _scope: &PluginScope) -> Option<serde_json::Value> {
            None
        }
        fn collect_now(&self, _scope: &PluginScope) -> CollectOutcome {
            CollectOutcome::NoData
        }
        fn login(
            &self,
            _scope: &PluginScope,
            _intent: &str,
            _values: &std::collections::BTreeMap<String, String>,
        ) -> LoginResult {
            LoginResult::Failure {
                message: "不支持".to_string(),
            }
        }
        fn logout(&self, _scope: &PluginScope) {}
        fn action(&self, _scope: &PluginScope, _action_id: &str, _value: Option<&str>) -> ActionResult {
            ActionResult::Done
        }
        fn submit_session(&self, _scope: &PluginScope, _key: &str, _text: &str) -> bool {
            false
        }
        fn task_step(
            &self,
            _scope: &PluginScope,
            request: &PluginTaskStepRequest,
        ) -> Result<PluginTaskStepResult, String> {
            lock(&self.calls).push(request.clone());
            lock(&self.steps)
                .pop_front()
                .unwrap_or_else(|| Ok(PluginTaskStepResult { finished: true, ..Default::default() }))
        }
        fn supports_task_step(&self) -> bool {
            true
        }
    }

    fn plan(id: i64) -> TaskPlan {
        TaskPlan {
            id,
            kind: "sync-bills".to_string(),
            cursor: String::new(),
            total: Some(5),
            unit: Some("条".to_string()),
            budget_ms: 5_000,
        }
    }

    #[test]
    fn 任务按批执行到完成并上报进度() {
        let invoker = FakeInvoker::new(vec![
            Ok(PluginTaskStepResult {
                cursor: Some("2".to_string()),
                done: Some(2),
                message: Some("第一批".to_string()),
                finished: false,
                failed: false,
            }),
            Ok(PluginTaskStepResult {
                cursor: Some("5".to_string()),
                done: Some(5),
                message: None,
                finished: true,
                failed: false,
            }),
        ]);
        let scope = PluginScope::plugin("com.demo");
        let cancel = AtomicBool::new(false);
        let mut reports = Vec::new();
        let summary = run_task(&invoker, &scope, &plan(11), &cancel, |detail| {
            reports.push(detail.to_string());
        }, || {});

        assert_eq!(invoker.call_count(), 2);
        assert!(reports[0].contains("2 / 5"));
        assert!(reports[0].contains("第一批"));
        assert!(reports[1].contains("5 / 5"));
        assert!(summary.error.is_none());
        let status = status(11).expect("应登记任务状态");
        assert!(!status.running);
        assert_eq!(status.done, 5);
    }

    #[test]
    fn 插件失败保留已完成进度() {
        let invoker = FakeInvoker::new(vec![Ok(PluginTaskStepResult {
            done: Some(3),
            message: Some("坏单".to_string()),
            finished: false,
            failed: true,
            cursor: None,
        })]);
        let summary = run_task(
            &invoker,
            &PluginScope::plugin("com.demo"),
            &plan(12),
            &AtomicBool::new(false),
            |_| {},
            || {},
        );
        assert_eq!(summary.error.as_deref(), Some("坏单"));
        assert!(summary.detail.contains("3 / 5"));
        let status = status(12).unwrap();
        assert!(status.failed);
        assert_eq!(status.done, 3);
    }

    #[test]
    fn 取消后不再调用下一批() {
        let invoker = FakeInvoker::new(vec![
            Ok(PluginTaskStepResult {
                done: Some(1),
                finished: false,
                ..Default::default()
            }),
            Ok(PluginTaskStepResult {
                done: Some(2),
                finished: true,
                ..Default::default()
            }),
        ]);
        let cancel = AtomicBool::new(false);
        let summary = run_task(
            &invoker,
            &PluginScope::plugin("com.demo"),
            &plan(13),
            &cancel,
            |_| cancel.store(true, Ordering::SeqCst),
            || {},
        );
        assert_eq!(invoker.call_count(), 1, "取消后不应再进下一批");
        assert!(summary.detail.contains("已取消"));
        assert!(status(13).unwrap().cancelled);
    }

    #[test]
    fn 插件抛错结束任务并保留游标() {
        let invoker = FakeInvoker::new(vec![Err("网络中断".to_string())]);
        let summary = run_task(
            &invoker,
            &PluginScope::plugin("com.demo"),
            &plan(14),
            &AtomicBool::new(false),
            |_| {},
            || {},
        );
        assert_eq!(summary.error.as_deref(), Some("网络中断"));
        assert!(status(14).unwrap().failed);
    }

    #[test]
    fn 同一作用域只允许一个运行中任务() {
        let key = "com.demo#inst_lease".to_string();
        assert!(acquire(&key, 1));
        assert!(!acquire(&key, 2), "同实例不允许并发任务");
        release(&key, 2);
        assert!(!acquire(&key, 3), "非持有者释放不应解除占用");
        release(&key, 1);
        assert!(acquire(&key, 4));
        release(&key, 4);
    }

    #[test]
    fn 不支持任务导出的端拒绝启动() {
        struct NoTask;
        impl PluginInvoker for NoTask {
            fn health(&self, _scope: &PluginScope) -> Option<PluginHealth> {
                None
            }
            fn auth_state(&self, _scope: &PluginScope) -> Option<AuthState> {
                None
            }
            fn detail_ui(&self, _scope: &PluginScope) -> Option<serde_json::Value> {
                None
            }
            fn collect_now(&self, _scope: &PluginScope) -> CollectOutcome {
                CollectOutcome::NoData
            }
            fn login(
                &self,
                _scope: &PluginScope,
                _intent: &str,
                _values: &std::collections::BTreeMap<String, String>,
            ) -> LoginResult {
                LoginResult::Failure {
                    message: "不支持".to_string(),
                }
            }
            fn logout(&self, _scope: &PluginScope) {}
            fn action(
                &self,
                _scope: &PluginScope,
                _action_id: &str,
                _value: Option<&str>,
            ) -> ActionResult {
                ActionResult::Done
            }
            fn submit_session(&self, _scope: &PluginScope, _key: &str, _text: &str) -> bool {
                false
            }
        }
        let request = PluginTaskRunRequest {
            kind: "sync".to_string(),
            title: "同步".to_string(),
            ..Default::default()
        };
        let result = start(
            Arc::new(NoTask),
            &PluginScope::plugin("com.demo"),
            &request,
        );
        assert!(result.is_err());
    }
}
