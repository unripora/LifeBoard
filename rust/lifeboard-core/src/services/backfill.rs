//! 插件历史回补任务。
//!
//! 插件自己在 `onAction` 里跑回补时，整批网络请求会一直占着「每插件单线程」，
//! 详情页等调用全被排队，用户看到的就是插件卡死。这里把回补搬到宿主：
//!
//! - 每天一次独立的 `fetch` 调用，**调用之间释放插件线程**，详情页随时可进；
//! - 进度登记到 [`crate::services::background`]，任务环与任务弹窗都能看到；
//! - 支持取消：置标志后，任务在下一个「天」的边界退出（单日内部无法中断）。
//!
//! 只回补原始条目所在的那次 `fetch`，不额外改历史聚合值——聚合仍由常规链路负责。

use crate::platform::plugin::{CollectOutcome, PluginInvoker, PluginScope};
use crate::services::background;
use chrono::{Duration, Local};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// 单次回补的最大天数，避免误传超大值把任务拖成几小时。
pub const MAX_DAYS: u32 = 90;

/// 启动一个回补任务，立即返回任务 id。
pub fn start(invoker: Arc<dyn PluginInvoker>, scope: &PluginScope, days: u32) -> Result<i64, String> {
    if !invoker.supports_collect_date() {
        return Err("当前端不支持按日回补".to_string());
    }
    let days = days.clamp(1, MAX_DAYS);
    let plugin_id = scope.plugin_id.clone();
    let handle = background::global().start("回补历史数据", &format!("{plugin_id} 准备中"));
    let id = handle.id;
    let cancel = handle.cancel.clone();
    let scope = scope.clone();
    std::thread::Builder::new()
        .name(format!("plugin-backfill-{plugin_id}"))
        .spawn(move || {
            let summary = run_collect(invoker.as_ref(), &scope, days, &cancel, |detail| {
                background::global().progress(id, detail);
            });
            background::global().finish(id, Some(&summary.detail), summary.error);
        })
        .map_err(|error| format!("启动回补线程失败：{error}"))?;
    Ok(id)
}

/// 一次回补的结果摘要。
pub struct BackfillSummary {
    pub detail: String,
    pub error: Option<String>,
}

/// 逐日采集。
///
/// [report] 用于上报「当前第几天」；测试里传一个收集器就能同步断言整条链路。
pub fn run_collect(
    invoker: &dyn PluginInvoker,
    scope: &PluginScope,
    days: u32,
    cancel: &AtomicBool,
    mut report: impl FnMut(&str),
) -> BackfillSummary {
    let today = Local::now().date_naive();
    let mut written = 0i64;
    let mut failures = 0u32;

    for offset in 0..days {
        if cancel.load(Ordering::SeqCst) {
            return BackfillSummary {
                detail: format!("已取消（完成 {offset}/{days} 天）"),
                error: None,
            };
        }
        let date = (today - Duration::days(offset as i64)).to_string();
        report(&format!("第 {}/{} 天（{}）", offset + 1, days, date));
        match invoker.collect_date(scope, &date) {
            CollectOutcome::Success { written: count } => written += count,
            CollectOutcome::NoData => {}
            CollectOutcome::NotLoggedIn => {
                return BackfillSummary {
                    detail: format!("第 {}/{} 天中止（{}）", offset + 1, days, date),
                    error: Some("登录已失效，请重新登录".to_string()),
                };
            }
            CollectOutcome::Failed { reason } => {
                failures += 1;
                eprintln!("[backfill] {} {date} 失败：{reason}", scope.plugin_id);
            }
        }
    }

    let mut detail = format!("完成 {days} 天，写入 {written} 项");
    if failures > 0 {
        detail.push_str(&format!("，{failures} 天失败"));
    }
    BackfillSummary { detail, error: None }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct FakeInvoker {
        supports: bool,
        outcome: CollectOutcome,
        dates: Mutex<Vec<String>>,
    }

    impl FakeInvoker {
        fn new(outcome: CollectOutcome) -> Self {
            Self {
                supports: true,
                outcome,
                dates: Mutex::new(Vec::new()),
            }
        }

        fn dates(&self) -> Vec<String> {
            self.dates.lock().unwrap().clone()
        }
    }

    impl PluginInvoker for FakeInvoker {
        fn health(&self, _scope: &PluginScope) -> Option<crate::platform::plugin::PluginHealth> {
            None
        }
        fn auth_state(&self, _scope: &PluginScope) -> Option<crate::platform::plugin::AuthState> {
            None
        }
        fn detail_ui(&self, _scope: &PluginScope) -> Option<serde_json::Value> {
            None
        }
        fn collect_now(&self, scope: &PluginScope) -> CollectOutcome {
            self.collect_date(scope, "2026-01-01")
        }
        fn collect_date(&self, _scope: &PluginScope, date: &str) -> CollectOutcome {
            self.dates.lock().unwrap().push(date.to_string());
            self.outcome.clone()
        }
        fn supports_collect_date(&self) -> bool {
            self.supports
        }
        fn login(
            &self,
            _scope: &PluginScope,
            _intent: &str,
            _values: &std::collections::BTreeMap<String, String>,
        ) -> crate::platform::plugin::LoginResult {
            crate::platform::plugin::LoginResult::Failure {
                message: "不支持".to_string(),
            }
        }
        fn logout(&self, _scope: &PluginScope) {}
        fn action(
            &self,
            _scope: &PluginScope,
            _action_id: &str,
            _value: Option<&str>,
        ) -> crate::platform::plugin::ActionResult {
            crate::platform::plugin::ActionResult::Done
        }
        fn submit_session(&self, _scope: &PluginScope, _key: &str, _text: &str) -> bool {
            false
        }
    }

    #[test]
    fn 按天回补并汇总写入数() {
        let invoker = FakeInvoker::new(CollectOutcome::Success { written: 2 });
        let cancel = AtomicBool::new(false);
        let mut reports = Vec::new();
        let scope = PluginScope::plugin("com.demo");
        let summary = run_collect(&invoker, &scope, 3, &cancel, |detail| {
            reports.push(detail.to_string());
        });

        let dates = invoker.dates();
        assert_eq!(dates.len(), 3);
        assert_eq!(reports.len(), 3);
        assert_ne!(dates[0], dates[1], "每天必须是不同日期");
        assert!(summary.error.is_none());
        assert!(summary.detail.contains("完成 3 天"));
        assert!(summary.detail.contains("写入 6 项"));
    }

    #[test]
    fn 登录失效立即中止() {
        let invoker = FakeInvoker::new(CollectOutcome::NotLoggedIn);
        let cancel = AtomicBool::new(false);
        let summary = run_collect(&invoker, &PluginScope::plugin("com.demo"), 5, &cancel, |_| {});
        assert_eq!(invoker.dates().len(), 1, "失效后不应继续请求后面的日期");
        assert!(summary.error.unwrap().contains("登录"));
    }

    #[test]
    fn 取消后不再请求新的日期() {
        let invoker = FakeInvoker::new(CollectOutcome::Success { written: 1 });
        let cancel = AtomicBool::new(false);
        let summary = run_collect(&invoker, &PluginScope::plugin("com.demo"), 10, &cancel, |_| {
            cancel.store(true, Ordering::SeqCst);
        });
        assert_eq!(invoker.dates().len(), 1, "首个进度回调里取消后应停在第一天之后");
        assert!(summary.detail.contains("已取消"));
    }

    #[test]
    fn 不支持按日采集时拒绝启动() {
        let mut invoker = FakeInvoker::new(CollectOutcome::NoData);
        invoker.supports = false;
        let arc = Arc::new(invoker);
        let result = start(arc, &PluginScope::plugin("com.demo"), 30);
        assert!(result.is_err());
    }
}
