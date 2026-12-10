//! 后台任务快照与注册表（Phase 5.5 / 回补任务）。
//!
//! 对应 Kotlin `TaskCenter`：顶栏任务环要回答「现在有活干吗」「刚才那些活干完了吗」。
//!
//! ## 为什么放在核心而不是壳
//!
//! `app.tasks` 是核心桥方法，桌面与安卓的 Rust Core 都走这里。
//! 任务的生产者（插件回补、同步）也在核心侧，只有一个注册表才不会出现
//! 「任务在跑、环不转」——这正是本文件此前恒返回空列表时的症状。
//!
//! ## 保留策略
//!
//! 进行中的一条都不丢；已完成的最多留 [`MAX_FINISHED`] 条。
//! 它只是给人看最近发生了什么，不是审计日志，进程重启后自然清空。

use chrono::Utc;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

/// 跑完的任务最多留这么多条
const MAX_FINISHED: usize = 30;

/// 一个任务的句柄：调用方用 `cancel` 检查是否被用户取消。
pub struct TaskHandle {
    pub id: i64,
    pub cancel: Arc<AtomicBool>,
}

struct TaskEntry {
    id: i64,
    title: String,
    detail: String,
    /// 任务归属的插件（插件任务才有）；生命周期操作据此拒绝卸载/停用。
    owner: Option<String>,
    started_at: i64,
    finished_at: Option<i64>,
    running: bool,
    error: Option<String>,
    cancel: Arc<AtomicBool>,
}

/// 进程级任务注册表。
pub struct TaskRegistry {
    tasks: Mutex<Vec<TaskEntry>>,
    next_id: AtomicI64,
}

impl TaskRegistry {
    pub fn new() -> Self {
        Self {
            tasks: Mutex::new(Vec::new()),
            next_id: AtomicI64::new(1),
        }
    }

    /// 登记一个正在跑的任务。调用方必须在结束时调用 [`Self::finish`]。
    pub fn start(&self, title: &str, detail: &str) -> TaskHandle {
        self.start_with_owner(None, title, detail)
    }

    /// 同上，额外记录任务归属的插件。
    ///
    /// 插件任务由端侧驱动（Android 在 Kotlin 里跑 `taskStep`），只登记在这张表里；
    /// 生命周期操作要判断「这个插件是否还在干活」，只能查 owner。
    pub fn start_with_owner(&self, owner: Option<&str>, title: &str, detail: &str) -> TaskHandle {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let cancel = Arc::new(AtomicBool::new(false));
        let entry = TaskEntry {
            id,
            title: title.to_string(),
            detail: detail.to_string(),
            owner: owner.map(|value| value.to_string()),
            started_at: Utc::now().timestamp_millis(),
            finished_at: None,
            running: true,
            error: None,
            cancel: cancel.clone(),
        };
        let mut tasks = self.lock();
        tasks.insert(0, entry);
        trim(&mut tasks);
        drop(tasks);
        TaskHandle { id, cancel }
    }

    /// 该插件是否有进行中的任务。
    pub fn is_owner_running(&self, owner: &str) -> bool {
        self.lock()
            .iter()
            .any(|task| task.running && task.owner.as_deref() == Some(owner))
    }

    /// 更新进行中任务的一句话进度（任务弹窗里展示）。
    pub fn progress(&self, id: i64, detail: &str) {
        let mut tasks = self.lock();
        if let Some(task) = tasks.iter_mut().find(|task| task.id == id && task.running) {
            task.detail = detail.to_string();
        }
    }

    /// 结束任务。`error` 为 `None` 表示正常完成。
    pub fn finish(&self, id: i64, detail: Option<&str>, error: Option<String>) {
        let mut tasks = self.lock();
        if let Some(task) = tasks.iter_mut().find(|task| task.id == id && task.running) {
            task.running = false;
            task.finished_at = Some(Utc::now().timestamp_millis());
            task.error = error;
            if let Some(detail) = detail {
                task.detail = detail.to_string();
            }
        }
        trim(&mut tasks);
    }

    /// 任务是否已被请求取消（Kotlin 驱动用它轮询批次边界）。
    pub fn cancelled(&self, id: i64) -> bool {
        self.lock()
            .iter()
            .find(|task| task.id == id)
            .map(|task| task.cancel.load(Ordering::SeqCst))
            .unwrap_or(false)
    }

    /// 请求取消：只置标志，由任务自己在下一个检查点退出。
    ///
    /// 返回 `false` 表示任务不存在或已经结束。
    pub fn cancel(&self, id: i64) -> bool {
        let tasks = self.lock();
        match tasks.iter().find(|task| task.id == id && task.running) {
            Some(task) => {
                task.cancel.store(true, Ordering::SeqCst);
                true
            }
            None => false,
        }
    }

    /// `app.tasks` 的返回结构：新任务在前，进行中全部保留。
    pub fn snapshot(&self) -> Value {
        let tasks = self.lock();
        let items: Vec<Value> = tasks
            .iter()
            .map(|task| {
                json!({
                    "id": task.id,
                    "title": task.title,
                    "detail": task.detail,
                    "startedAt": task.started_at,
                    "finishedAt": task.finished_at,
                    "running": task.running,
                    "error": task.error,
                })
            })
            .collect();
        json!({ "tasks": items })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<TaskEntry>> {
        self.tasks.lock().unwrap_or_else(|error| error.into_inner())
    }
}

impl Default for TaskRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// 进程级实例。生产代码只走这一份。
pub fn global() -> &'static TaskRegistry {
    static INSTANCE: OnceLock<TaskRegistry> = OnceLock::new();
    INSTANCE.get_or_init(TaskRegistry::new)
}

/// `app.tasks` 的返回结构。
pub fn snapshot() -> Value {
    global().snapshot()
}

/// 进行中的全部保留，已完成只留最新的 [`MAX_FINISHED`] 条。
fn trim(tasks: &mut Vec<TaskEntry>) {
    let mut kept = 0;
    tasks.retain(|task| {
        if task.running {
            true
        } else {
            kept += 1;
            kept <= MAX_FINISHED
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 快照结构与后台任务契约一致() {
        let registry = TaskRegistry::new();
        let value = registry.snapshot();
        assert!(value.get("tasks").and_then(Value::as_array).is_some());
        assert!(value["tasks"].as_array().unwrap().is_empty());
    }

    #[test]
    fn 归属插件的任务结束前一直算运行中() {
        let registry = TaskRegistry::new();
        let handle = registry.start_with_owner(Some("com.demo"), "同步账单", "准备中");
        assert!(registry.is_owner_running("com.demo"));
        assert!(!registry.is_owner_running("com.other"));

        registry.finish(handle.id, Some("完成"), None);
        assert!(!registry.is_owner_running("com.demo"));
    }

    #[test]
    fn 启动与进度与结束() {
        let registry = TaskRegistry::new();
        let handle = registry.start("回补历史数据", "准备中");
        registry.progress(handle.id, "第 1/30 天");

        let running = registry.snapshot();
        let task = &running["tasks"][0];
        assert_eq!(task["running"], true);
        assert_eq!(task["detail"], "第 1/30 天");

        registry.finish(handle.id, Some("完成，写入 42 项"), None);
        let done = registry.snapshot();
        let task = &done["tasks"][0];
        assert_eq!(task["running"], false);
        assert_eq!(task["detail"], "完成，写入 42 项");
        assert!(task["finishedAt"].as_i64().is_some());
    }

    #[test]
    fn 取消只置标志且已结束任务不可取消() {
        let registry = TaskRegistry::new();
        let handle = registry.start("回补历史数据", "");
        assert!(registry.cancel(handle.id));
        assert!(handle.cancel.load(Ordering::SeqCst));

        registry.finish(handle.id, None, None);
        assert!(!registry.cancel(handle.id));
    }

    #[test]
    fn 取消后可读取取消标志() {
        let registry = TaskRegistry::new();
        let handle = registry.start("任务", "");
        assert!(!registry.cancelled(handle.id));
        assert!(registry.cancel(handle.id));
        assert!(registry.cancelled(handle.id));
        assert!(!registry.cancelled(999), "未知任务不应报已取消");
    }

    #[test]
    fn 已完成任务按上限裁剪而进行中全保留() {
        let registry = TaskRegistry::new();
        for _ in 0..(MAX_FINISHED + 5) {
            let handle = registry.start("任务", "");
            registry.finish(handle.id, None, None);
        }
        let running = registry.start("仍在跑", "");
        let tasks = registry.snapshot();
        let list = tasks["tasks"].as_array().unwrap();
        assert_eq!(list.iter().filter(|task| task["running"] == true).count(), 1);
        assert_eq!(list.len(), MAX_FINISHED + 1);
        assert_eq!(list[0]["id"], running.id);
    }
}
