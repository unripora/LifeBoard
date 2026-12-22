//! UniFFI 边界（Phase 3.6 骨架 / Phase 6.1 装配）。
//!
//! 只暴露三件事：
//! - `bridge_call(method, paramsJson) -> String`：与 Kotlin `BridgeDispatcher` 相同的
//!   `{ok,result|error}` 信封，外壳无需理解业务；
//! - 事件轮询 `poll_event() -> Option<String>`：核心 → 宿主的事件先入队，由宿主取走；
//! - [`CoreHandle::open`]：传入数据库路径与宿主回调，装配完整业务服务。
//!
//! 事件刻意先用**轮询**而不是宿主回调：Android（JNI）与 Swift 的 callback 生命周期
//! 差异较大，先保证「有事件、能拿到、顺序稳定」这条闭环，等真机接入时再决定是否
//! 补 push 回调。
//!
//! 宿主能力（设置、采集周期、读屏开关、文件选择）通过 [`callbacks`] 的
//! 「外部实现」接口注入；未注入即保持核心的降级分支，不伪造成功。
//!
//! 绑定产物不入库：Kotlin/Swift 文件由 `uniffi-bindgen` 生成到 `build/`，
//! 避免把生成代码当源码维护。

pub mod callbacks;
pub mod plugin;
pub mod plugin_json;
pub mod sync;

use crate::bridge::methods::register_all;
use crate::bridge::Dispatcher;
use crate::db::Db;
use crate::services::app::AppInfo;
use crate::services::AppServices;
use crate::CORE_VERSION;
use callbacks::{
    CaptureAdapter, CollectionAdapter, FilePickerAdapter, HostCapture, HostCollection,
    HostFilePicker, HostSettings, SettingsAdapter,
};
use plugin::{
    HostPluginDetail, HostPluginHost, HostPluginInvoker, HostPluginWeb, HostPluginWidgets,
    PluginDetailAdapter, PluginHostAdapter, PluginInvokerAdapter, PluginWebAdapter,
    PluginWidgetsAdapter,
};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Arc, Mutex};

/// 事件队列上限；宿主长时间不轮询时不无限增长。
pub const MAX_EVENTS: usize = 256;

/// 插件侧宿主能力聚合（Phase 6.2b）。
///
/// 五个能力各自可选：桌面/测试只实现其中一部分时，未实现的部分保持核心的
/// 降级分支。之所以聚合成一个对象而不是继续给 [`CoreHandle::open`] 加参数，
/// 是因为宿主能力会随阶段继续增加，参数列表会失控。
#[derive(uniffi::Object)]
pub struct HostPlugins {
    host: Option<Arc<dyn HostPluginHost>>,
    invoker: Option<Arc<dyn HostPluginInvoker>>,
    detail: Option<Arc<dyn HostPluginDetail>>,
    web: Option<Arc<dyn HostPluginWeb>>,
    widgets: Option<Arc<dyn HostPluginWidgets>>,
}

#[uniffi::export]
impl HostPlugins {
    #[uniffi::constructor]
    pub fn new(
        host: Option<Arc<dyn HostPluginHost>>,
        invoker: Option<Arc<dyn HostPluginInvoker>>,
        detail: Option<Arc<dyn HostPluginDetail>>,
        web: Option<Arc<dyn HostPluginWeb>>,
        widgets: Option<Arc<dyn HostPluginWidgets>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            host,
            invoker,
            detail,
            web,
            widgets,
        })
    }
}

/// 打开核心所需的宿主信息。
///
/// 关于页（`app.info`）必须展示真实包名与版本，核心默认值只描述自身，
/// 因此由壳侧在构造时注入。字段与 Kotlin `AppInfoDto` 一一对应。
#[derive(Debug, Clone, uniffi::Record)]
pub struct CoreConfig {
    /// SQLite 文件绝对路径；父目录不存在时核心会创建。
    pub db_path: String,
    pub package_id: String,
    pub version_name: String,
    pub app_label: String,
    pub build_number: i64,
    pub os_description: String,
    pub device_description: String,
    pub min_platform: String,
    pub target_platform: String,
    pub updated_at: String,
}

impl CoreConfig {
    fn app_info(&self) -> AppInfo {
        AppInfo {
            package_id: self.package_id.clone(),
            version_name: self.version_name.clone(),
            app_label: self.app_label.clone(),
            build_number: self.build_number,
            os_description: self.os_description.clone(),
            device_description: self.device_description.clone(),
            min_platform: self.min_platform.clone(),
            target_platform: self.target_platform.clone(),
            updated_at: self.updated_at.clone(),
        }
    }
}

/// 核心打开失败。
///
/// 只有「数据库打不开」会走到这里：迁移失败、版本过高、同路径单写者冲突
/// 都属于存储层错误，宿主应把它当成「核心不可用」处理，而不是继续调桥。
///
/// 字段名用 `detail` 而不是 `message`：UniFFI 生成的 Kotlin 会把它做成
/// `Storage(val detail: String) : CoreException()`，而 `Exception.message`
/// 是既有属性；若字段也叫 `message`，生成代码里的 `override val message`
/// 会与构造参数同名，Kotlin 编译器报重载歧义。
#[derive(Debug, uniffi::Error)]
pub enum CoreError {
    Storage { detail: String },
}

impl std::fmt::Display for CoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CoreError::Storage { detail } => write!(f, "{detail}"),
        }
    }
}

impl std::error::Error for CoreError {}

/// 绑定层持有的核心句柄。
#[derive(uniffi::Object)]
pub struct CoreHandle {
    dispatcher: Dispatcher,
    events: Mutex<VecDeque<String>>,
    /// 保活：桥处理器各自克隆用到的 `Arc`，但平台回调对象与数据库单写者
    /// 登记需要跟随句柄一起存活，直到宿主显式释放。
    _services: AppServices,
}

#[uniffi::export]
impl CoreHandle {
    /// 打开数据库并装配全部业务服务。
    ///
    /// 宿主回调全部可选：传 `null` 表示该能力在平台上不可用，核心按降级
    /// 分支返回安全默认（设置读取为空、采集周期固定 `OFF`、文件选择失败）。
    #[uniffi::constructor]
    pub fn open(
        config: CoreConfig,
        settings: Option<Arc<dyn HostSettings>>,
        collection: Option<Arc<dyn HostCollection>>,
        capture: Option<Arc<dyn HostCapture>>,
        file_picker: Option<Arc<dyn HostFilePicker>>,
        plugins: Option<Arc<HostPlugins>>,
    ) -> Result<Arc<Self>, CoreError> {
        let db = Db::open(Path::new(&config.db_path))
            .map_err(|detail| CoreError::Storage { detail })?;
        let mut services = AppServices::new(Arc::new(db)).with_app_info(config.app_info());
        if let Some(host) = settings {
            services = services.with_settings(Arc::new(SettingsAdapter(host)));
        }
        if let Some(host) = collection {
            services = services.with_collection(Arc::new(CollectionAdapter(host)));
        }
        if let Some(host) = capture {
            services = services.with_capture(Arc::new(CaptureAdapter(host)));
        }
        if let Some(host) = file_picker {
            services = services.with_file_picker(Arc::new(FilePickerAdapter(host)));
        }
        if let Some(bundle) = plugins {
            if let Some(host) = bundle.host.clone() {
                services = services.with_plugin_host(Arc::new(PluginHostAdapter(host)));
            }
            if let Some(invoker) = bundle.invoker.clone() {
                services = services.with_plugin_invoker(Arc::new(PluginInvokerAdapter(invoker)));
            }
            if let Some(detail) = bundle.detail.clone() {
                services = services.with_plugin_detail(Arc::new(PluginDetailAdapter(detail)));
            }
            if let Some(web) = bundle.web.clone() {
                services = services.with_plugin_web(Arc::new(PluginWebAdapter(web)));
            }
            if let Some(widgets) = bundle.widgets.clone() {
                services = services.with_plugin_widgets(Arc::new(PluginWidgetsAdapter(widgets)));
            }
        }

        let mut dispatcher = Dispatcher::new();
        register_all(&mut dispatcher, Some(&services));
        Ok(Arc::new(Self {
            dispatcher,
            events: Mutex::new(VecDeque::new()),
            _services: services,
        }))
    }

    /// 调用一个桥方法；参数与返回值都是 JSON 字符串。
    ///
    /// 空串或 `null` 视为无参数；非法 JSON 返回 `PARAM_INVALID` 信封，
    /// 与业务失败区分开，避免外壳把它当成核心异常。
    pub fn bridge_call(&self, method: String, params_json: Option<String>) -> String {
        let params = match params_json {
            None => None,
            Some(text) if text.trim().is_empty() || text.trim() == "null" => None,
            Some(text) => match serde_json::from_str::<Value>(&text) {
                Ok(value) => Some(value),
                Err(_) => {
                    return json!({
                        "ok": false,
                        "error": { "code": "PARAM_INVALID", "message": "参数不是合法 JSON" },
                    })
                    .to_string()
                }
            },
        };
        self.dispatcher.dispatch(&method, params.as_ref()).to_string()
    }

    /// 执行一次同步：网络交给宿主传输回调，合并与落地留在核心。
    ///
    /// 返回 JSON：成功 `{"ok":true,"merged":"<base64>",...}`，失败
    /// `{"ok":false,"error":{"code","message"}}`。`merged` 由宿主持久化为下次的 base。
    pub fn sync_run(
        &self,
        transport: Arc<dyn sync::HostSyncTransport>,
        root: String,
        device_id: String,
        base: Option<Vec<u8>>,
    ) -> String {
        sync::run_sync_ffi(&self._services, transport, root, device_id, base)
    }

    /// 备份当前状态到远端（`source` 为 `manual` 或 `auto`）。
    pub fn sync_backup(
        &self,
        transport: Arc<dyn sync::HostSyncTransport>,
        root: String,
        device_id: String,
        source: String,
    ) -> String {
        sync::backup_ffi(&self._services, transport, root, device_id, source)
    }

    /// 列出远端备份。
    pub fn sync_backups_list(
        &self,
        transport: Arc<dyn sync::HostSyncTransport>,
        root: String,
        device_id: String,
    ) -> String {
        sync::list_backups_ffi(transport, root, device_id)
    }

    /// 从远端备份恢复。
    pub fn sync_restore(
        &self,
        transport: Arc<dyn sync::HostSyncTransport>,
        root: String,
        device_id: String,
        backup_id: String,
    ) -> String {
        sync::restore_backup_ffi(&self._services, transport, root, device_id, backup_id)
    }

    /// 导出本地快照（base64 gzip）供宿主保存为文件。
    pub fn sync_export_local(&self, device_id: String) -> String {
        sync::export_local_ffi(&self._services, device_id)
    }

    /// 用本地备份文件恢复（旧快照格式，只读兼容）。
    pub fn sync_import_local(&self, data: Vec<u8>) -> String {
        sync::import_local_ffi(&self._services, data)
    }

    /// Phase 4：创建 `.lbbackup.zip` 本地备份（`data_root` 为应用私有数据根）。
    pub fn local_backup_zip(&self, device_id: String, source: String, data_root: String) -> String {
        sync::local_backup_zip_ffi(&self._services, device_id, source, data_root)
    }

    /// Phase 4：校验并暂存本地备份，下一次启动时应用。
    pub fn local_restore_zip(
        &self,
        device_id: String,
        data_root: String,
        data: Vec<u8>,
    ) -> String {
        sync::local_restore_zip_ffi(&self._services, device_id, data_root, data)
    }

    /// Phase 4：每日自动备份。
    pub fn maybe_daily_backup(&self, device_id: String, data_root: String) -> String {
        sync::maybe_daily_backup_ffi(&self._services, device_id, data_root)
    }

    /// Phase 4：数据库健康检查。
    pub fn db_health(&self) -> String {
        sync::db_health_ffi(&self._services)
    }

    /// Phase 4：VACUUM + 启用增量回收。
    pub fn db_vacuum(&self) -> String {
        sync::db_vacuum_ffi(&self._services)
    }

    pub fn core_version(&self) -> String {
        CORE_VERSION.to_string()
    }

    /// 取一条核心 → 宿主的事件；没有则返回 `null`。
    pub fn poll_event(&self) -> Option<String> {
        let mut queue = self.events.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        queue.pop_front()
    }

    /// 把事件放进队列（调度到点、插件状态变化等以后都走这里）。
    ///
    /// `payload_json` 不是合法 JSON 时按普通字符串编码，保证事件不丢。
    pub fn emit_event(&self, event: String, payload_json: String) {
        let payload = serde_json::from_str::<Value>(&payload_json)
            .unwrap_or_else(|_| Value::String(payload_json));
        let envelope = json!({ "event": event, "payload": payload }).to_string();
        let mut queue = self.events.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if queue.len() < MAX_EVENTS {
            queue.push_back(envelope);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_path(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "lifeboard_ffi_{tag}_{}_{}_{nanos}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ))
    }

    fn cleanup(path: &Path) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    fn config(path: &Path, tag: &str) -> CoreConfig {
        CoreConfig {
            db_path: path.display().to_string(),
            package_id: "com.lifeboard.app".to_string(),
            version_name: "0.3.9".to_string(),
            app_label: "LifeBoard".to_string(),
            build_number: 20_001,
            os_description: format!("Android {tag}"),
            device_description: "test-device".to_string(),
            min_platform: "29".to_string(),
            target_platform: "36".to_string(),
            updated_at: "2026-11-30".to_string(),
        }
    }

    fn open_bare(path: &Path, tag: &str) -> Arc<CoreHandle> {
        CoreHandle::open(config(path, tag), None, None, None, None, None).unwrap()
    }

    #[derive(Default)]
    struct MemorySettings(Mutex<std::collections::BTreeMap<String, String>>);

    impl HostSettings for MemorySettings {
        fn contains(&self, key: String) -> bool {
            self.0.lock().unwrap().contains_key(&key)
        }
        fn get(&self, key: String) -> String {
            self.0.lock().unwrap().get(&key).cloned().unwrap_or_default()
        }
        fn put(&self, key: String, value: String) {
            self.0.lock().unwrap().insert(key, value);
        }
    }

    #[test]
    fn 关于信息来自注入的宿主配置() {
        let path = temp_path("appinfo");
        let handle = open_bare(&path, "16");
        let envelope: Value =
            serde_json::from_str(&handle.bridge_call("app.info".into(), None)).unwrap();
        assert_eq!(envelope["ok"], true);
        assert_eq!(envelope["result"]["packageId"], "com.lifeboard.app");
        assert_eq!(envelope["result"]["versionName"], "0.3.9");
        assert_eq!(envelope["result"]["buildNumber"], 20_001);
        drop(handle);
        cleanup(&path);
    }

    #[test]
    fn 核心版本通过统一信封返回() {
        let path = temp_path("version");
        let handle = open_bare(&path, "16");
        let envelope: Value =
            serde_json::from_str(&handle.bridge_call("core.version".into(), None)).unwrap();
        assert_eq!(envelope["ok"], true);
        assert_eq!(envelope["result"]["coreVersion"], CORE_VERSION);
        drop(handle);
        cleanup(&path);
    }

    #[test]
    fn 未注入设置回调时读写降级() {
        let path = temp_path("no-settings");
        let handle = open_bare(&path, "16");

        let read: Value =
            serde_json::from_str(&handle.bridge_call("settings.get".into(), Some("{\"key\":\"k\"}".into())))
                .unwrap();
        assert_eq!(read["ok"], true);
        assert_eq!(read["result"], Value::Null);

        let write: Value = serde_json::from_str(&handle.bridge_call(
            "settings.set".into(),
            Some("{\"key\":\"k\",\"value\":\"v\"}".into()),
        ))
        .unwrap();
        assert_eq!(write["ok"], false);
        assert_eq!(write["error"]["code"], "INTERNAL");
        drop(handle);
        cleanup(&path);
    }

    #[test]
    fn 注入设置回调后读写闭环() {
        let path = temp_path("settings");
        let store = Arc::new(MemorySettings::default());
        let handle =
            CoreHandle::open(config(&path, "16"), Some(store), None, None, None, None).unwrap();

        let write: Value = serde_json::from_str(&handle.bridge_call(
            "settings.set".into(),
            Some("{\"key\":\"ui_shell\",\"value\":\"web\"}".into()),
        ))
        .unwrap();
        assert_eq!(write["ok"], true);

        let read: Value = serde_json::from_str(&handle.bridge_call(
            "settings.get".into(),
            Some("{\"key\":\"ui_shell\"}".into()),
        ))
        .unwrap();
        assert_eq!(read["result"], "web");
        drop(handle);
        cleanup(&path);
    }

    #[test]
    fn 同一数据库第二次打开被单写者拒绝() {
        let path = temp_path("single");
        let first = open_bare(&path, "16");
        let second = CoreHandle::open(config(&path, "16"), None, None, None, None, None);
        match second {
            Ok(_) => panic!("同一路径不应允许第二个核心"),
            Err(CoreError::Storage { detail }) => {
                assert!(detail.contains("单写者"), "实际错误：{detail}")
            }
        }
        drop(first);
        cleanup(&path);
    }

    #[test]
    fn 未知方法与非法参数各自编码() {
        let path = temp_path("invalid");
        let handle = open_bare(&path, "16");
        let unknown: Value = serde_json::from_str(
            &handle.bridge_call("does.not.exist".into(), None),
        )
        .unwrap();
        assert_eq!(unknown["error"]["code"], "METHOD_NOT_FOUND");

        let invalid: Value = serde_json::from_str(
            &handle.bridge_call("core.version".into(), Some("{oops".into())),
        )
        .unwrap();
        assert_eq!(invalid["error"]["code"], "PARAM_INVALID");

        // 空串与字面量 null 都当作无参数
        let blank: Value =
            serde_json::from_str(&handle.bridge_call("core.version".into(), Some("  ".into())))
                .unwrap();
        assert_eq!(blank["ok"], true);
        drop(handle);
        cleanup(&path);
    }

    #[test]
    fn 事件先进先出且可解析() {
        let path = temp_path("events");
        let handle = open_bare(&path, "16");
        handle.emit_event("plugin.changed".into(), r#"{"pluginId":"dsh"}"#.into());
        handle.emit_event("scheduler.due".into(), "not-json".into());

        let first: Value = serde_json::from_str(&handle.poll_event().unwrap()).unwrap();
        assert_eq!(first["event"], "plugin.changed");
        assert_eq!(first["payload"]["pluginId"], "dsh");

        let second: Value = serde_json::from_str(&handle.poll_event().unwrap()).unwrap();
        assert_eq!(second["payload"], "not-json");

        assert!(handle.poll_event().is_none());
        drop(handle);
        cleanup(&path);
    }

    #[test]
    fn 事件队列有上限但不会阻塞() {
        let path = temp_path("events-cap");
        let handle = open_bare(&path, "16");
        for index in 0..(MAX_EVENTS + 10) {
            handle.emit_event("tick".into(), format!("{index}"));
        }
        let mut count = 0;
        while handle.poll_event().is_some() {
            count += 1;
        }
        assert_eq!(count, MAX_EVENTS);
        drop(handle);
        cleanup(&path);
    }

    /// 固定的插件宿主：只回一行已信任插件，其余按未实现处理。
    struct FakePluginHost;

    impl HostPluginHost for FakePluginHost {
        fn engine_available(&self) -> bool {
            true
        }
        fn refresh_json(&self) -> String {
            r#"[{"pluginId":"com.demo","displayName":"演示","packageName":"com.demo","versionName":"1.0","archiveName":"demo.jsplugin","metricCount":2,"trusted":true,"signatureHashes":["aa"],"needsLogin":true}]"#.to_string()
        }
        fn pending_json(&self) -> String {
            "[]".to_string()
        }
        fn broken_json(&self) -> String {
            "[]".to_string()
        }
        fn install(&self, _path: String) -> String {
            r#"{"kind":"FAILED","message":"测试不支持安装"}"#.to_string()
        }
        fn confirm_overwrite(&self, _package_name: String) -> bool {
            false
        }
        fn discard_staged(&self) {}
        fn trust(&self, _package_name: String, _signature_hashes: Vec<String>) -> bool {
            true
        }
        fn revoke_trust(&self, _plugin_id: String) -> bool {
            true
        }
        fn uninstall(&self, _plugin_id: String, _clear_data: bool) -> bool {
            true
        }
        fn clear_plugin_data(&self, _plugin_id: String) -> bool {
            true
        }
        fn uninstall_pending(&self, _archive_name: String) -> bool {
            true
        }
        fn instances_json(&self, _plugin_id: String) -> String {
            "[]".to_string()
        }
        fn instance_create_json(&self, _plugin_id: String, _label: String) -> Option<String> {
            None
        }
        fn instance_rename(&self, _plugin_id: String, _instance_id: String, _label: String) -> bool {
            false
        }
        fn instance_delete(&self, _plugin_id: String, _instance_id: String) -> bool {
            false
        }
    }

    struct FakePluginInvoker;

    impl HostPluginInvoker for FakePluginInvoker {
        fn health_json(&self, _plugin_id: String, _instance_id: String) -> Option<String> {
            Some(r#"{"state":"HEALTHY"}"#.to_string())
        }
        fn auth_state_json(&self, _plugin_id: String, _instance_id: String) -> Option<String> {
            Some(r#"{"state":"LOGGED_OUT"}"#.to_string())
        }
        fn detail_ui_json(&self, _plugin_id: String, _instance_id: String) -> Option<String> {
            None
        }
        fn header_ui_json(&self, _plugin_id: String, _instance_id: String) -> Option<String> {
            None
        }
        fn collect_now_json(&self, _plugin_id: String, _instance_id: String) -> String {
            r#"{"state":"SUCCESS","written":3}"#.to_string()
        }
        fn login_json(
            &self,
            _plugin_id: String,
            _instance_id: String,
            _intent: String,
            _values_json: String,
        ) -> String {
            r#"{"state":"SUCCESS"}"#.to_string()
        }
        fn logout(&self, _plugin_id: String, _instance_id: String) {}
        fn action_json(
            &self,
            _plugin_id: String,
            _instance_id: String,
            _action_id: String,
            _value: Option<String>,
        ) -> String {
            r#"{"done":true}"#.to_string()
        }
        fn submit_session(
            &self,
            _plugin_id: String,
            _instance_id: String,
            _key: String,
            _text: String,
        ) -> bool {
            true
        }
    }

    struct FakePluginWidgets;

    impl HostPluginWidgets for FakePluginWidgets {
        fn list_widgets_json(&self) -> String {
            "[]".to_string()
        }
        fn tree_json(
            &self,
            _plugin_id: String,
            _instance_id: String,
            _widget_id: String,
        ) -> Option<String> {
            None
        }
        fn action_json(
            &self,
            _plugin_id: String,
            _instance_id: String,
            _action_id: String,
            _value: Option<String>,
        ) -> String {
            r#"{"done":true}"#.to_string()
        }
        fn submit_session(
            &self,
            _plugin_id: String,
            _instance_id: String,
            _key: String,
            _text: String,
        ) -> bool {
            true
        }
    }

    fn open_with_plugins(path: &Path, tag: &str) -> Arc<CoreHandle> {
        let bundle = HostPlugins::new(
            Some(Arc::new(FakePluginHost)),
            Some(Arc::new(FakePluginInvoker)),
            None,
            None,
            Some(Arc::new(FakePluginWidgets)),
        );
        CoreHandle::open(
            config(path, tag),
            None,
            None,
            None,
            None,
            Some(bundle),
        )
        .unwrap()
    }

    #[test]
    fn 注入插件宿主后页面与列表来自宿主() {
        let path = temp_path("plugin-host");
        let handle = open_with_plugins(&path, "16");

        let page: Value =
            serde_json::from_str(&handle.bridge_call("plugin.page".into(), None)).unwrap();
        assert_eq!(page["result"]["engineUnavailable"], false);
        assert_eq!(page["result"]["installed"][0]["pluginId"], "com.demo");
        // 列表首屏先读缓存，健康度/登录态由后台刷新回填
        let mut latest = page;
        for _ in 0..60 {
            if latest["result"]["installed"][0]["healthy"] == serde_json::json!(true)
                && latest["result"]["installed"][0]["loginText"] == serde_json::json!("未登录")
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
            latest = serde_json::from_str(&handle.bridge_call("plugin.page".into(), None)).unwrap();
        }
        assert_eq!(latest["result"]["installed"][0]["healthy"], true);
        assert_eq!(latest["result"]["installed"][0]["loginText"], "未登录");

        let list: Value =
            serde_json::from_str(&handle.bridge_call("plugin.list".into(), None)).unwrap();
        assert_eq!(list["result"]["ready"], true);
        assert_eq!(list["result"]["installed"][0]["displayName"], "演示");
        drop(handle);
        cleanup(&path);
    }

    #[test]
    fn 插件同步与动作走注入的调用方() {
        let path = temp_path("plugin-invoker");
        let handle = open_with_plugins(&path, "16");

        let sync: Value = serde_json::from_str(&handle.bridge_call(
            "plugin.sync".into(),
            Some(r#"{"pluginId":"com.demo"}"#.into()),
        ))
        .unwrap();
        assert_eq!(sync["result"]["ok"], true, "实际回包：{sync}");
        assert_eq!(sync["result"]["message"], "同步完成，写入 3 项");

        let action: Value = serde_json::from_str(&handle.bridge_call(
            "plugin.action".into(),
            Some(r#"{"pluginId":"com.demo","actionId":"refresh"}"#.into()),
        ))
        .unwrap();
        assert_eq!(action["result"]["ok"], true);
        drop(handle);
        cleanup(&path);
    }

    #[test]
    fn 未注入插件宿主时保持降级() {
        let path = temp_path("plugin-none");
        let handle = open_bare(&path, "16");

        let page: Value =
            serde_json::from_str(&handle.bridge_call("plugin.page".into(), None)).unwrap();
        assert_eq!(page["result"]["engineUnavailable"], false);
        assert!(page["result"]["installed"].as_array().unwrap().is_empty());

        let sync: Value = serde_json::from_str(&handle.bridge_call(
            "plugin.sync".into(),
            Some(r#"{"pluginId":"com.demo"}"#.into()),
        ))
        .unwrap();
        assert_eq!(sync["result"]["ok"], false);
        assert_eq!(sync["result"]["message"], "插件能力未装配");
        drop(handle);
        cleanup(&path);
    }
}
