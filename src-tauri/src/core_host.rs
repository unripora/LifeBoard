//! 桌面同进程 Rust 核心（Phase 8.6）。
//!
//! 桌面只有这一条核心路径：不启动任何子进程，`bridge_call` 直接调 [`Dispatcher`]；
//! 插件宿主、代理、DPAPI、文件选择等宿主能力由 `platform` / `plugins` 注入。
//! Phase 2 设置存储已切到 SQLite `app_setting`；启动时先把旧 `java.util.prefs`
//! 一次性迁移到 DB，再以 `DbSettingsStore` 装配核心。

use crate::platform::dialog::BlockingFilePicker;
use crate::platform::migration::migrate_legacy_storage;
use crate::platform::prefs::PrefsSettingsStore;
use crate::platform::secret::DpapiCodec;
use crate::plugins::invoker::DesktopInvoker;
use crate::plugins::repository::PluginRepository;
use crate::plugins::web::DesktopWeb;
use crate::plugins::widgets::DesktopWidgets;
use crate::plugins::PluginRegistry;
use crate::proxy_host::build_proxy;
use lifeboard_core::bridge::methods::register_all;
use lifeboard_core::bridge::Dispatcher;
use lifeboard_core::db::settings::DbSettingsStore;
use lifeboard_core::db::Db;
use lifeboard_core::platform::plugin::{FilePicker, PluginDetailStore, PluginInvoker};
use lifeboard_core::platform::{
    CaptureBackend, CollectionBackend, RefreshInterval, SettingsStore,
};
use lifeboard_core::services::AppServices;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::Duration;

/// 同进程核心句柄。装配后只读，可被多个 `spawn_blocking` 并发调用。
pub struct CoreHost {
    dispatcher: Dispatcher,
    /// 装配了插件宿主时持有盘面，进程退出时统一关闭插件线程。
    registry: Option<Arc<PluginRegistry>>,
    /// 桌面同步上下文；未装配时 `sync.*` 明确返回不可用。
    sync: Option<Arc<crate::sync::service::SyncContext>>,
}

impl CoreHost {
    /// 插件注册表（未装配插件宿主时为 `None`）。
    ///
    /// 给 `plugins/protocol.rs` 用：网页协议要按 pluginId 校验「这个包是否已信任」，
    /// 否则任何本地页面都能通过协议读到未信任包里的静态资源。
    pub fn plugin_registry(&self) -> Option<Arc<PluginRegistry>> {
        self.registry.clone()
    }

    /// 派发一次桥调用，永远返回 `{ok,result|error}` 信封。
    pub fn call(&self, method: &str, params: Option<&Value>) -> Value {
        if method.starts_with("sync.") {
            return match &self.sync {
                Some(context) => context.dispatch(method, params),
                None => serde_json::json!({
                    "ok": false,
                    "error": { "code": "SYNC_UNAVAILABLE", "message": "当前内核未装配同步能力" }
                }),
            };
        }
        self.dispatcher.dispatch(method, params)
    }
}

impl Drop for CoreHost {
    fn drop(&mut self) {
        if let Some(registry) = &self.registry {
            registry.shutdown_all();
        }
    }
}

/// 核心装配阶段。
#[derive(Debug, Clone, PartialEq, Eq)]
enum Phase {
    /// 正在装配（启动时与 `core_retry` 期间）。
    Starting,
    /// 装配完成，`host` 可用。
    Ready,
    /// 装配失败：等待者立即拿到原因。
    Failed(String),
    /// 已退出（`clear` 之后）。
    Stopped,
}

struct Slot {
    host: Option<Arc<CoreHost>>,
    phase: Phase,
}

/// 壳侧共享状态：唯一的核心句柄，装配后由命令层并发读取。
///
/// 窗口先于核心创建，页面首批 `bridge_call` 可能早于装配完成：
/// 调用方用 [`HostState::wait_ready`] 等装配结束，而不是直接报「尚未启动」。
pub struct HostState {
    slot: Mutex<Slot>,
    changed: Condvar,
}

impl Default for HostState {
    fn default() -> Self {
        Self {
            // 进程启动即开始装配（见 main.rs setup）
            slot: Mutex::new(Slot {
                host: None,
                phase: Phase::Starting,
            }),
            changed: Condvar::new(),
        }
    }
}

impl HostState {
    fn lock(&self) -> std::sync::MutexGuard<'_, Slot> {
        self.slot.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// 等待核心就绪，最多等 `timeout`；装配失败或已退出时立即返回原因。
    pub fn wait_ready(&self, timeout: Duration) -> Result<Arc<CoreHost>, String> {
        let guard = self.lock();
        // 重试期间若已有可用核心，直接用它服务，不让页面卡住
        let (guard, _) = self
            .changed
            .wait_timeout_while(guard, timeout, |slot| {
                slot.phase == Phase::Starting && slot.host.is_none()
            })
            .unwrap_or_else(|error| error.into_inner());
        if let (Phase::Ready | Phase::Starting, Some(host)) = (&guard.phase, &guard.host) {
            return Ok(host.clone());
        }
        match &guard.phase {
            Phase::Failed(reason) => Err(format!("核心启动失败：{reason}")),
            Phase::Stopped => Err("核心已关闭".to_string()),
            Phase::Starting => Err(format!("核心启动超时（{} 秒）", timeout.as_secs())),
            Phase::Ready => Err("核心尚未启动".to_string()),
        }
    }

    /// 重新开始装配（`core_retry`）：期间到达的调用会等待结果。
    pub fn begin(&self) {
        self.lock().phase = Phase::Starting;
    }

    pub fn replace(&self, host: Arc<CoreHost>) {
        // 旧核心在锁外析构：析构要关插件线程，不能拖住等待者
        let old = {
            let mut slot = self.lock();
            slot.phase = Phase::Ready;
            slot.host.replace(host)
        };
        self.changed.notify_all();
        drop(old);
    }

    /// 装配失败：唤醒等待者并带上原因。
    pub fn fail(&self, reason: &str) {
        {
            let mut slot = self.lock();
            // 已有可用核心时（重试失败）保留旧核心继续服务
            slot.phase = if slot.host.is_some() {
                Phase::Ready
            } else {
                Phase::Failed(reason.to_string())
            };
        }
        self.changed.notify_all();
    }

    pub fn clear(&self) {
        let old = {
            let mut slot = self.lock();
            slot.phase = Phase::Stopped;
            slot.host.take()
        };
        self.changed.notify_all();
        drop(old);
    }
}

/// 数据库位置，与 Kotlin 桌面一致：`%USERPROFILE%\.lifeboard\lifeboard.db`。
pub fn db_path() -> PathBuf {
    lifeboard_dir().join("lifeboard.db")
}

pub(crate) fn lifeboard_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".lifeboard")
}

/// 打开真实数据库并装配全部 86 个桥方法。
///
/// 失败原因直接透传：单写者冲突、迁移失败、目录不可写都要让壳层看见，
/// 不能静默回退到「空核心」。
pub fn open(app: &tauri::AppHandle) -> Result<Arc<CoreHost>, String> {
    let old_prefs = Arc::new(PrefsSettingsStore::open()?);
    let data_dir = lifeboard_dir();
    // Phase 4：上一次本地恢复若已暂存，此时所有 DB 连接均已关闭，先替换数据库再打开；
    // 替换失败直接返回错误（当前库保持原样/已尝试回滚），不带着半恢复状态启动。
    if let Some(applied) = lifeboard_core::services::backup::apply_pending_restore(&data_dir)? {
        crate::log_line(&format!(
            "restore: 已应用本地备份 schema={} blobs={} previousBackup={}",
            applied.schema, applied.blob_count, applied.previous_backup
        ));
    }
    let db = Arc::new(Db::open(db_path())?);
    // Phase 2 第一步：先同步完成旧设置/信任/插件包迁移，再以 DB 设置装配核心；
    // 迁移失败直接拒绝启动，避免半迁移状态。
    let report = migrate_legacy_storage(&db, &old_prefs)?;
    if !report.already_done {
        crate::log_line(&format!(
            "storage_migration: settings={} packages={} trusted={} skipped={}",
            report.settings,
            report.packages,
            report.trusted_packages,
            report.skipped_packages
        ));
    }
    if let Ok(maintenance) = crate::platform::storage_maintenance::reconcile_and_gc(&db) {
        if maintenance.broken > 0
            || maintenance.pending_cleared > 0
            || maintenance.versions_pruned > 0
            || maintenance.blobs_removed > 0
        {
            crate::log_line(&format!(
                "storage_maintenance: broken={} pendingCleared={} pruned={} blobsRemoved={}",
                maintenance.broken,
                maintenance.pending_cleared,
                maintenance.versions_pruned,
                maintenance.blobs_removed
            ));
        }
    }
    let settings: Arc<dyn SettingsStore> = Arc::new(DbSettingsStore::new(db.clone()));
    // Phase 4：每日自动备份（当天已有则跳过）；失败只记日志，不阻断启动
    let device_id = settings.get("sync.device_id");
    match lifeboard_core::services::backup::maybe_create_daily_backup(
        db.as_ref(),
        &data_dir,
        &device_id,
        Some(settings.as_ref()),
    ) {
        Ok(Some(report)) => crate::log_line(&format!(
            "backup: 自动备份 {}（{} 字节，schema {}）",
            report.file_name, report.size, report.schema
        )),
        Ok(None) => {}
        Err(error) => crate::log_line(&format!("backup: 自动备份失败 {error}")),
    }
    // Phase 4 / T4.3：迁移后空闲页占比高时执行一次 VACUUM（写入标记避免每次启动触发），
    // 并把 auto_vacuum 切到 INCREMENTAL 供后续增量回收。
    if settings.get("storage.vacuum.v26") != "done" {
        if let Ok(health) = lifeboard_core::services::backup::check_health(db.as_ref()) {
            if health.freelist_ratio >= 0.25 || health.freelist_count > 1000 {
                match lifeboard_core::services::backup::vacuum_db(db.as_ref()) {
                    Ok(report) => crate::log_line(&format!(
                        "storage_vacuum: before={} after={} freelist {} -> {} autoVacuum={}",
                        report.before_bytes,
                        report.after_bytes,
                        report.before_freelist,
                        report.after_freelist,
                        report.auto_vacuum
                    )),
                    Err(error) => crate::log_line(&format!("storage_vacuum: 失败 {error}")),
                }
            }
            settings.put("storage.vacuum.v26", "done");
        }
    }
    // 增量回收少量空闲页（启用 incremental 后才有实际效果）
    let _ = lifeboard_core::services::backup::incremental_vacuum(db.as_ref(), 128);
    let host = Arc::new(open_with_db(db, settings.clone(), true, Some(app))?);
    spawn_auto_refresh(Arc::downgrade(&host), settings);
    Ok(host)
}

/// 自动刷新：按 `collect_interval` 周期重新判定当日任务完成状态。
///
/// 与 Kotlin `DesktopCollectionBackend` 等价——它不是「从系统读数据」，而是
/// 按周期重算达成状态并落库。定时器活在进程内，应用关闭即停止。
/// 周期变化由 `JsonCollectionBackend::set_interval` 写入设置，这里每 60 秒重读一次，
/// 不需要跨线程信号。
///
/// 线程只持 `Weak`：`HostState::clear` / `replace` 后核心要能真正析构
/// （关插件线程、释放 Db 单写者登记），升级失败即退出线程。
fn spawn_auto_refresh(host: Weak<CoreHost>, settings: Arc<dyn SettingsStore>) {
    let _ = std::thread::Builder::new()
        .name("lifeboard-auto-refresh".to_string())
        .spawn(move || {
            let mut last = std::time::Instant::now();
            loop {
                std::thread::sleep(Duration::from_secs(60));
                if host.strong_count() == 0 {
                    return;
                }
                let interval = RefreshInterval::from_name(&settings.get(COLLECT_INTERVAL_KEY))
                    .unwrap_or(RefreshInterval::Off);
                let minutes = interval_minutes(interval);
                if minutes == 0 {
                    continue;
                }
                if last.elapsed() >= Duration::from_secs(minutes * 60) {
                    // 升级出的强引用只活在这一次调用里，调用结束立即释放
                    let Some(host) = host.upgrade() else {
                        return;
                    };
                    let _ = host.call("panel.task.reevaluate", None);
                    last = std::time::Instant::now();
                }
            }
        });
}

fn interval_minutes(interval: RefreshInterval) -> u64 {
    match interval {
        RefreshInterval::Off => 0,
        RefreshInterval::Min30 => 30,
        RefreshInterval::Hour1 => 60,
        RefreshInterval::Hour6 => 360,
        RefreshInterval::Hour12 => 720,
        RefreshInterval::Daily => 1440,
    }
}

#[cfg(test)]
fn open_at(db_path: PathBuf, settings: Arc<dyn SettingsStore>) -> Result<CoreHost, String> {
    open_impl(db_path, settings, false, None)
}

/// `assemble` 为真时接入桌面插件宿主与本地代理（阶段 B）。
fn open_impl(
    db_path: PathBuf,
    settings: Arc<dyn SettingsStore>,
    assemble: bool,
    app: Option<&tauri::AppHandle>,
) -> Result<CoreHost, String> {
    let db = Arc::new(Db::open(db_path)?);
    open_with_db(db, settings, assemble, app)
}

fn open_with_db(
    db: Arc<Db>,
    settings: Arc<dyn SettingsStore>,
    assemble: bool,
    app: Option<&tauri::AppHandle>,
) -> Result<CoreHost, String> {
    let collection = Arc::new(JsonCollectionBackend::new(settings.clone()));

    let mut services = AppServices::new(db.clone())
        .with_settings(settings.clone())
        .with_collection(collection)
        .with_capture(Arc::new(UnavailableCapture))
        // 任务编排的开始/结束提醒；桌面时间触发需要应用常驻运行
        .with_notifier(Arc::new(DesktopNotifier));

    let mut registry = None;
    if assemble {
        let app = app.ok_or_else(|| "装配插件宿主缺少应用句柄".to_string())?;
        let plugin_registry =
            PluginRegistry::new(db.clone(), settings.clone(), Arc::new(DpapiCodec), app);
        // 同一个调用器同时服务桥方法与 `ctx.backfill`：回补任务要逐日调 `fetch`，
        // 用不同实例会各自持有健康度缓存，行为不一致。
        let invoker: Arc<DesktopInvoker> = Arc::new(DesktopInvoker::new(plugin_registry.clone()));
        let invoker_arc: Arc<dyn PluginInvoker> = invoker.clone();
        let detail_arc: Arc<dyn PluginDetailStore> = invoker;
        plugin_registry.set_invoker(&invoker_arc);
        services = services
            .with_file_picker(Arc::new(BlockingFilePicker))
            .with_plugin_host(Arc::new(PluginRepository::new(plugin_registry.clone())))
            .with_plugin_invoker(invoker_arc)
            .with_plugin_detail(detail_arc)
            .with_plugin_web(Arc::new(DesktopWeb::new(plugin_registry.clone())))
            .with_plugin_widgets(Arc::new(DesktopWidgets::new(plugin_registry.clone())))
            .with_plugin_sessions(plugin_registry.sessions())
            .with_proxy(build_proxy(plugin_registry.clone()));
        registry = Some(plugin_registry);
    } else {
        services = services.with_file_picker(Arc::new(UnavailableFilePicker));
    }

    let mut dispatcher = Dispatcher::new();
    register_all(&mut dispatcher, Some(&services));

    // 桌面没有系统级任务计划：应用运行期间由本进程轮询到点。
    // 应用未启动时错过的时间触发不补跑（与计划一致）。
    if assemble {
        spawn_workflow_ticker(lifeboard_core::services::workflow::WorkflowService::from_services(&services));
    }

    let sync = assemble.then(|| {
        Arc::new(crate::sync::service::SyncContext {
            db: db.clone(),
            settings: settings.clone(),
            secret: Arc::new(DpapiCodec),
            dir: crate::sync::config::sync_dir(),
        })
    });

    Ok(CoreHost {
        dispatcher,
        registry,
        sync,
    })
}

/// 自动刷新周期：持久化到设置；调度器在 [`spawn_auto_refresh`] 中每 60 秒重读。
pub struct JsonCollectionBackend {
    settings: Arc<dyn SettingsStore>,
}

impl JsonCollectionBackend {
    fn new(settings: Arc<dyn SettingsStore>) -> Self {
        Self { settings }
    }
}

impl CollectionBackend for JsonCollectionBackend {
    fn supports_auto_refresh(&self) -> bool {
        true
    }

    fn current_interval(&self) -> RefreshInterval {
        let raw = self.settings.get(COLLECT_INTERVAL_KEY);
        RefreshInterval::from_name(&raw).unwrap_or(RefreshInterval::Off)
    }

    fn set_interval(&self, interval: RefreshInterval) {
        self.settings.put(COLLECT_INTERVAL_KEY, interval.name());
    }
}

/// 与 Kotlin `DesktopCollectionBackend.KEY_INTERVAL` 保持同名，便于对照排查。
const COLLECT_INTERVAL_KEY: &str = "collect_interval";

/// 桌面没有系统级读屏开关；如实声明不可用。
struct UnavailableCapture;

impl CaptureBackend for UnavailableCapture {
    fn available(&self) -> bool {
        false
    }

    fn pause_on_screen_off(&self) -> bool {
        false
    }

    fn set_pause_on_screen_off(&self, _value: bool) {}
}

/// 阶段 A 没有阻塞式文件选择；插件安装会走核心既有的「当前环境不支持」分支。
struct UnavailableFilePicker;

impl FilePicker for UnavailableFilePicker {
    fn pick_file(&self) -> Option<String> {
        None
    }
}

/// 桌面系统通知：任务编排的开始/结束提醒走 `notify-rust`。
struct DesktopNotifier;
impl lifeboard_core::platform::Notifier for DesktopNotifier {
    fn notify(&self, title: &str, body: &str, important: bool) -> Result<(), String> {
        let urgency = if important {
            notify_rust::Urgency::Critical
        } else {
            notify_rust::Urgency::Normal
        };
        notify_rust::Notification::new()
            .summary(title)
            .body(body)
            .urgency(urgency)
            .show()
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}

/// 桌面时间触发：每 15 秒检查一次已登记的下一次到点。
///
/// 应用运行期间才有效；关闭应用后错过的时间点不补跑。
fn spawn_workflow_ticker(service: lifeboard_core::services::workflow::WorkflowService) {
    use std::collections::HashMap;
    use std::time::Duration;

    std::thread::spawn(move || {
        let mut tracking: HashMap<(i64, i64), i64> = HashMap::new();
        refresh_workflow_alarms(&service, &mut tracking);
        loop {
            std::thread::sleep(Duration::from_secs(15));
            let now = chrono::Utc::now().timestamp_millis();
            let due: Vec<((i64, i64), i64)> = tracking
                .iter()
                .filter(|(_, at)| **at <= now)
                .map(|(key, at)| (*key, *at))
                .collect();
            for ((job_id, trigger_id), at) in due {
                let _ = service.trigger(job_id, trigger_id, Some(at));
            }
            refresh_workflow_alarms(&service, &mut tracking);
        }
    });
}

fn refresh_workflow_alarms(
    service: &lifeboard_core::services::workflow::WorkflowService,
    tracking: &mut std::collections::HashMap<(i64, i64), i64>,
) {
    let schedule = service.schedule();
    let Some(alarms) = schedule.get("alarms").and_then(|value| value.as_array()) else {
        return;
    };
    let mut next = std::collections::HashMap::new();
    for alarm in alarms {
        let job_id = alarm.get("jobId").and_then(|value| value.as_i64());
        let trigger_id = alarm.get("triggerId").and_then(|value| value.as_i64());
        let at = alarm.get("atMillis").and_then(|value| value.as_i64());
        if let (Some(job_id), Some(trigger_id), Some(at)) = (job_id, trigger_id, at) {
            next.insert((job_id, trigger_id), at);
        }
    }
    *tracking = next;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicU64, Ordering};

    #[derive(Default)]
    struct MemorySettings(Mutex<BTreeMap<String, String>>);

    impl SettingsStore for MemorySettings {
        fn contains(&self, key: &str) -> bool {
            self.0.lock().map(|guard| guard.contains_key(key)).unwrap_or(false)
        }

        fn get(&self, key: &str) -> String {
            self.0
                .lock()
                .ok()
                .and_then(|guard| guard.get(key).cloned())
                .unwrap_or_default()
        }

        fn put(&self, key: &str, value: &str) {
            if let Ok(mut guard) = self.0.lock() {
                guard.insert(key.to_string(), value.to_string());
            }
        }
    }

    fn temp_db() -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "lb-core-host-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("lifeboard.db")
    }

    #[test]
    fn 同进程核心装配后可派发基础桥方法() {
        let path = temp_db();
        let host = open_at(path.clone(), Arc::new(MemorySettings::default())).expect("装配失败");

        let version = host.call("core.version", None);
        assert_eq!(version["ok"], true);
        // 跟随核心迁移常量：写死版本号会在每次数据库迁移后变成过期基线
        assert_eq!(
            version["result"]["schemaVersion"],
            json!(lifeboard_core::db::SCHEMA_VERSION)
        );

        let info = host.call("app.info", None);
        assert_eq!(info["ok"], true);
        assert_eq!(info["result"]["packageId"], "com.lifeboard.core");

        let list = host.call("panel.list", None);
        assert_eq!(list["ok"], true, "panel.list 实际：{list}");

        let set = host.call(
            "settings.set",
            Some(&json!({ "key": "theme", "value": "dark" })),
        );
        assert_eq!(set["ok"], true);
        let got = host.call("settings.get", Some(&json!({ "key": "theme" })));
        assert_eq!(got["result"], "dark");

        // 阶段 A 未装配插件宿主：必须返回空列表，而不是连接错误
        let plugins = host.call("plugin.list", None);
        assert_eq!(plugins["ok"], true);
        assert_eq!(plugins["result"]["installed"], json!([]));
        assert_eq!(plugins["result"]["pending"], json!([]));
        assert_eq!(plugins["result"]["broken"], json!([]));

        drop(host);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn 核心未就绪时等待装配完成() {
        let state = Arc::new(HostState::default());
        let path = temp_db();
        let waiter = {
            let state = state.clone();
            std::thread::spawn(move || state.wait_ready(Duration::from_secs(10)).map(|_| ()))
        };
        std::thread::sleep(Duration::from_millis(100));
        let host = open_at(path.clone(), Arc::new(MemorySettings::default())).expect("装配失败");
        state.replace(Arc::new(host));
        assert!(waiter.join().unwrap().is_ok(), "装配完成后等待者应拿到核心");
        state.clear();
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn 装配失败立即返回原因() {
        let state = Arc::new(HostState::default());
        let waiter = {
            let state = state.clone();
            std::thread::spawn(move || state.wait_ready(Duration::from_secs(30)).map(|_| ()))
        };
        std::thread::sleep(Duration::from_millis(50));
        let started = std::time::Instant::now();
        state.fail("单写者冲突");
        let error = waiter.join().unwrap().unwrap_err();
        assert!(error.contains("单写者冲突"), "实际：{error}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn 等待超时返回明确错误() {
        let state = HostState::default();
        let error = state.wait_ready(Duration::from_millis(50)).err().unwrap();
        assert!(error.contains("超时"), "实际：{error}");
    }

    #[test]
    fn 自动刷新线程不延长核心寿命() {
        let path = temp_db();
        let settings: Arc<dyn SettingsStore> = Arc::new(MemorySettings::default());
        let host = Arc::new(open_at(path.clone(), settings.clone()).expect("装配失败"));
        spawn_auto_refresh(Arc::downgrade(&host), settings);
        let weak = Arc::downgrade(&host);
        drop(host);
        assert!(weak.upgrade().is_none(), "刷新线程不应持有核心强引用");
        // 核心已析构：同一数据库可再次以单写者打开
        let again = open_at(path.clone(), Arc::new(MemorySettings::default()));
        assert!(again.is_ok(), "旧核心未释放单写者：{:?}", again.err());
        drop(again);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
