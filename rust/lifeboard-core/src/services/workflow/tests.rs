//! 任务编排的集成式单测：用假插件调用器验证或/且、串行失败与跨天作废。

use super::*;
use crate::platform::plugin::{
    ActionResult, AuthState, CollectOutcome, LoginResult, PluginHealth, PluginInvoker,
    PluginScope,
};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

struct FakeInvoker {
    calls: Mutex<Vec<String>>,
    fail_on: Mutex<Option<String>>,
}

impl FakeInvoker {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            fail_on: Mutex::new(None),
        })
    }

    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn fail_on(&self, needle: &str) {
        *self.fail_on.lock().unwrap() = Some(needle.to_string());
    }

    fn should_fail(&self, call: &str) -> bool {
        self.fail_on
            .lock()
            .unwrap()
            .as_deref()
            .map(|needle| call.contains(needle))
            .unwrap_or(false)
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
    fn collect_now(&self, scope: &PluginScope) -> CollectOutcome {
        let call = format!("collect:{}", scope.plugin_id);
        self.calls.lock().unwrap().push(call.clone());
        if self.should_fail(&call) {
            CollectOutcome::Failed { reason: "采集失败".to_string() }
        } else {
            CollectOutcome::Success { written: 1 }
        }
    }
    fn login(
        &self,
        _scope: &PluginScope,
        _intent: &str,
        _values: &BTreeMap<String, String>,
    ) -> LoginResult {
        LoginResult::Failure { message: "不支持".to_string() }
    }
    fn logout(&self, _scope: &PluginScope) {}
    fn action(&self, scope: &PluginScope, action_id: &str, _value: Option<&str>) -> ActionResult {
        let call = format!("action:{}:{}", scope.plugin_id, action_id);
        self.calls.lock().unwrap().push(call.clone());
        if self.should_fail(&call) {
            ActionResult::Failed("动作失败".to_string())
        } else if action_id == "message" {
            ActionResult::ShowMessage("操作提示".to_string())
        } else {
            ActionResult::Done
        }
    }
    fn submit_session(&self, _scope: &PluginScope, _key: &str, _text: &str) -> bool {
        false
    }
}

fn at(text: &str) -> i64 {
    use chrono::TimeZone;
    let date = chrono::NaiveDate::parse_from_str(&text[..10], "%Y-%m-%d").unwrap();
    chrono::Local
        .from_local_datetime(&date.and_hms_opt(0, 0, 0).unwrap())
        .single()
        .unwrap()
        .timestamp_millis()
}

fn temp_db() -> (Arc<Db>, PathBuf) {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = std::env::temp_dir().join(format!(
        "lifeboard_workflow_svc_{}_{}_{nanos}.db",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    ));
    (Arc::new(Db::open(&path).unwrap()), path)
}

fn service(
    db: Arc<Db>,
    invoker: Arc<FakeInvoker>,
    clock: Arc<AtomicI64>,
) -> WorkflowService {
    let moving = clock.clone();
    WorkflowService {
        db,
        invoker: Some(invoker),
        plugin_host: None,
        notifier: None,
        clock: Arc::new(move || moving.load(Ordering::SeqCst)),
        guard: Arc::new(Mutex::new(())),
    }
}

fn collect_action(plugin: &str) -> WorkflowAction {
    WorkflowAction {
        kind: ACTION_COLLECT.to_string(),
        plugin_id: plugin.to_string(),
        ..WorkflowAction::default()
    }
}

fn action(plugin: &str, id: &str) -> WorkflowAction {
    WorkflowAction {
        kind: ACTION_ACTION.to_string(),
        plugin_id: plugin.to_string(),
        action_id: id.to_string(),
        ..WorkflowAction::default()
    }
}

fn time_trigger(minute: i64, repeat: &str) -> WorkflowTrigger {
    WorkflowTrigger {
        kind: TRIGGER_TIME.to_string(),
        time_minute: minute,
        repeat_type: repeat.to_string(),
        ..WorkflowTrigger::default()
    }
}

#[test]
fn 或模式触发后按顺序串行执行() {
    let (db, path) = temp_db();
    let invoker = FakeInvoker::new();
    let clock = Arc::new(AtomicI64::new(at("2026-12-09")));
    let service = service(db.clone(), invoker.clone(), clock);
    let job = WorkflowJob {
        name: "每日记账".to_string(),
        match_mode: MATCH_ANY.to_string(),
        triggers: vec![time_trigger(480, REPEAT_DAILY)],
        actions: vec![
            collect_action("autoaccounting"),
            action("ezbookkeeping", "sync-now"),
        ],
        ..WorkflowJob::default()
    };
    let saved = service.save(job);
    let id = saved["jobId"].as_i64().unwrap();
    assert_eq!(saved["ok"], true);

    let result = service.trigger(id, 1, None);
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(
        invoker.calls(),
        vec![
            "collect:autoaccounting".to_string(),
            "action:ezbookkeeping:sync-now".to_string()
        ]
    );
    let page = service.page();
    assert_eq!(page["runs"][0]["status"], STATUS_SUCCESS);
    drop(service);
    drop(db);
    let _ = std::fs::remove_file(path);
}

#[test]
fn 且模式需所有触发满足后才执行() {
    let (db, path) = temp_db();
    let invoker = FakeInvoker::new();
    let clock = Arc::new(AtomicI64::new(at("2026-12-09")));
    let service = service(db.clone(), invoker.clone(), clock);
    let job = WorkflowJob {
        name: "两条都到才跑".to_string(),
        match_mode: MATCH_ALL.to_string(),
        triggers: vec![time_trigger(480, REPEAT_DAILY), time_trigger(1200, REPEAT_DAILY)],
        actions: vec![collect_action("p1")],
        ..WorkflowJob::default()
    };
    let id = service.save(job)["jobId"].as_i64().unwrap();

    assert_eq!(service.trigger(id, 1, None)["ok"], true);
    assert!(invoker.calls().is_empty(), "只到了第一条，不应执行");

    assert_eq!(service.trigger(id, 2, None)["ok"], true);
    assert_eq!(invoker.calls(), vec!["collect:p1".to_string()]);

    // 执行成功后本轮清空：再单独到第二条不会立刻重跑
    service.trigger(id, 2, None);
    assert_eq!(invoker.calls().len(), 1);
    drop(service);
    drop(db);
    let _ = std::fs::remove_file(path);
}

#[test]
fn 串行执行遇到失败立即停止() {
    let (db, path) = temp_db();
    let invoker = FakeInvoker::new();
    invoker.fail_on("collect:p2");
    let clock = Arc::new(AtomicI64::new(at("2026-12-09")));
    let service = service(db.clone(), invoker.clone(), clock);
    let job = WorkflowJob {
        name: "失败即停".to_string(),
        match_mode: MATCH_ANY.to_string(),
        triggers: vec![time_trigger(480, REPEAT_DAILY)],
        actions: vec![
            collect_action("p1"),
            collect_action("p2"),
            collect_action("p3"),
        ],
        ..WorkflowJob::default()
    };
    let id = service.save(job)["jobId"].as_i64().unwrap();
    let result = service.run(id);
    assert_eq!(result["ok"], false);
    assert_eq!(
        invoker.calls(),
        vec!["collect:p1".to_string(), "collect:p2".to_string()],
        "后续动作不应执行"
    );
    let page = service.page();
    assert_eq!(page["runs"][0]["status"], STATUS_FAILED);
    drop(service);
    drop(db);
    let _ = std::fs::remove_file(path);
}

#[test]
fn 动作调用失败中断后续执行而合法提示继续() {
    for failed in [true, false] {
        let (db, path) = temp_db();
        let invoker = FakeInvoker::new();
        if failed { invoker.fail_on("action:p1:message"); }
        let clock = Arc::new(AtomicI64::new(at("2026-12-09")));
        let service = service(db.clone(), invoker.clone(), clock);
        let job = WorkflowJob {
            name: "动作结果".to_string(),
            triggers: vec![time_trigger(480, REPEAT_DAILY)],
            actions: vec![action("p1", "message"), collect_action("p2")],
            ..WorkflowJob::default()
        };
        let id = service.save(job)["jobId"].as_i64().unwrap();
        let result = service.run(id);
        assert_eq!(result["ok"], !failed);
        assert_eq!(invoker.calls().len(), if failed { 1 } else { 2 });
        assert_eq!(service.page()["runs"][0]["status"], if failed { STATUS_FAILED } else { STATUS_SUCCESS });
        drop(service);
        drop(db);
        let _ = std::fs::remove_file(path);
    }
}

#[test]
fn 只执行一次未凑齐次日作废并记失败() {
    let (db, path) = temp_db();
    let invoker = FakeInvoker::new();
    let clock = Arc::new(AtomicI64::new(at("2026-12-09")));
    let service = service(db.clone(), invoker.clone(), clock.clone());
    let mut once = time_trigger(480, REPEAT_ONCE);
    once.date = "2026-12-09".to_string();
    let job = WorkflowJob {
        name: "且含一次性".to_string(),
        match_mode: MATCH_ALL.to_string(),
        triggers: vec![once, time_trigger(1200, REPEAT_DAILY)],
        actions: vec![collect_action("p1")],
        ..WorkflowJob::default()
    };
    let id = service.save(job)["jobId"].as_i64().unwrap();
    service.trigger(id, 1, None);
    assert!(invoker.calls().is_empty());

    // 次日重排：昨日未凑齐，应作废并留下失败记录
    clock.store(at("2026-12-10"), Ordering::SeqCst);
    let schedule = service.schedule();
    assert!(schedule["alarms"].as_array().unwrap().len() >= 1);
    let page = service.page();
    let failed = page["runs"]
        .as_array()
        .unwrap()
        .iter()
        .any(|run| run["message"].as_str().unwrap_or("").contains("已作废"));
    assert!(failed, "应记录一条作废失败：{page}");
    drop(service);
    drop(db);
    let _ = std::fs::remove_file(path);
}

#[test]
fn 超过触发器上限会拒绝保存而不截断配置() {
    let (db, path) = temp_db();
    let invoker = FakeInvoker::new();
    let clock = Arc::new(AtomicI64::new(at("2026-12-09")));
    let service = service(db.clone(), invoker, clock);
    let job = WorkflowJob {
        name: "超限触发器".to_string(),
        triggers: (0..=planner::MAX_TRIGGERS)
            .map(|_| time_trigger(480, REPEAT_DAILY))
            .collect(),
        actions: vec![collect_action("p")],
        ..WorkflowJob::default()
    };
    let result = service.save(job);
    assert_eq!(result["ok"], false);
    assert!(result["message"].as_str().unwrap().contains("最多"));
    assert!(store::list_jobs(&db, false).unwrap().is_empty());
    drop(service);
    drop(db);
    let _ = std::fs::remove_file(path);
}

#[test]
fn 已有执行中记录时拒绝重复进入() {
    let (db, path) = temp_db();
    let invoker = FakeInvoker::new();
    let now = at("2026-12-09");
    let clock = Arc::new(AtomicI64::new(now));
    let service = service(db.clone(), invoker.clone(), clock);
    let job = WorkflowJob {
        name: "防重入".to_string(),
        triggers: vec![time_trigger(480, REPEAT_DAILY)],
        actions: vec![collect_action("p1")],
        ..WorkflowJob::default()
    };
    let id = service.save(job)["jobId"].as_i64().unwrap();
    store::insert_run(&db, id, "TIME", now, STATUS_RUNNING).unwrap();
    let result = service.run(id);
    assert_eq!(result["ok"], false);
    assert!(result["message"].as_str().unwrap().contains("执行中"));
    assert!(invoker.calls().is_empty());
    drop(service);
    drop(db);
    let _ = std::fs::remove_file(path);
}
