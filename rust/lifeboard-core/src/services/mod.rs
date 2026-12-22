//! 业务服务层（Phase 5）。
//!
//! 每个业务域一个模块，只依赖 [`Db`] 与平台能力 trait；桥层只做
//! 「参数解码 → 调服务 → 结果编码」，与 Kotlin `ApplicationBridge` 的分工一致。
//! 逐域迁移，未迁移的方法由桥层如实返回 `NOT_MIGRATED`。

pub mod app;
pub mod backfill;
pub mod backup;
pub mod background;
pub mod chart;
pub mod dashboard;
pub mod diagnostics;
pub mod log;
pub mod metric;
pub mod plugin;
pub mod plugin_auth;
pub mod plugin_header;
pub mod plugin_instances;
pub mod plugin_node;
pub mod plugin_page;
pub mod plugin_runtime;
pub mod plugin_skin_auth;
pub mod plugin_task;
pub mod remind;
pub mod rule;
pub mod rule_dto;
pub mod rule_match;
pub mod rule_store;
pub mod schedule;
pub mod settings;
pub mod source;
pub mod storage;
pub mod surface_config;
pub mod sync;
pub mod system_usage;
pub mod task;
pub mod task_dto;
pub mod task_store;
pub mod trend;
pub mod workflow;

use crate::db::Db;
use crate::platform::plugin::{
    FilePicker, PluginDetailStore, PluginHost, PluginInvoker, PluginSessions, PluginWeb,
    PluginWidgets,
};
use crate::platform::{CaptureBackend, CollectionBackend, Notifier, SettingsStore};
use crate::proxy::ProxyService;
use crate::services::app::AppInfo;
use crate::services::plugin::PluginPageState;
use std::sync::{Arc, Mutex};

/// 应用服务容器。
pub struct AppServices {
    db: Arc<Db>,
    proxy: Option<Arc<ProxyService>>,
    settings: Option<Arc<dyn SettingsStore>>,
    collection: Option<Arc<dyn CollectionBackend>>,
    capture: Option<Arc<dyn CaptureBackend>>,
    app_info: AppInfo,
    plugin_host: Option<Arc<dyn PluginHost>>,
    plugin_invoker: Option<Arc<dyn PluginInvoker>>,
    plugin_detail: Option<Arc<dyn PluginDetailStore>>,
    file_picker: Option<Arc<dyn FilePicker>>,
    plugin_web: Option<Arc<dyn PluginWeb>>,
    plugin_widgets: Option<Arc<dyn PluginWidgets>>,
    plugin_sessions: Option<Arc<dyn PluginSessions>>,
    plugin_state: Arc<Mutex<PluginPageState>>,
    notifier: Option<Arc<dyn Notifier>>,
}

impl AppServices {
    pub fn new(db: Arc<Db>) -> Self {
        Self {
            db,
            proxy: None,
            settings: None,
            collection: None,
            capture: None,
            app_info: AppInfo::default(),
            plugin_host: None,
            plugin_invoker: None,
            plugin_detail: None,
            file_picker: None,
            plugin_web: None,
            plugin_widgets: None,
            plugin_sessions: None,
            plugin_state: Arc::new(Mutex::new(PluginPageState::default())),
            notifier: None,
        }
    }

    /// 注入关于页信息；未注入时用核心默认值。
    pub fn with_app_info(mut self, info: AppInfo) -> Self {
        self.app_info = info;
        self
    }

    /// 装配插件安装与信任；未装配时插件页为空列表、写入返回 `false`。
    pub fn with_plugin_host(mut self, host: Arc<dyn PluginHost>) -> Self {
        self.plugin_host = Some(host);
        self
    }

    /// 装配插件业务调用；未装配时健康度/登录态为空、动作返回失败。
    pub fn with_plugin_invoker(mut self, invoker: Arc<dyn PluginInvoker>) -> Self {
        self.plugin_invoker = Some(invoker);
        self
    }

    /// 装配详情页原始数据读取；未装配时「全部数据」为空。
    pub fn with_plugin_detail(mut self, detail: Arc<dyn PluginDetailStore>) -> Self {
        self.plugin_detail = Some(detail);
        self
    }

    /// 装配插件包文件选择；未装配时 `plugin.install` 返回「当前环境不支持选择文件」。
    pub fn with_file_picker(mut self, picker: Arc<dyn FilePicker>) -> Self {
        self.file_picker = Some(picker);
        self
    }

    /// 装配插件网页与受控网络；未装配时前端回落到节点协议。
    pub fn with_plugin_web(mut self, web: Arc<dyn PluginWeb>) -> Self {
        self.plugin_web = Some(web);
        self
    }

    /// 装配插件卡片；未装配时卡片列表为空、动作返回失败。
    pub fn with_plugin_widgets(mut self, widgets: Arc<dyn PluginWidgets>) -> Self {
        self.plugin_widgets = Some(widgets);
        self
    }

    /// 装配插件会话；未装配时 `session:<key>:*` 绑定按「由插件提供」降级。
    pub fn with_plugin_sessions(mut self, sessions: Arc<dyn PluginSessions>) -> Self {
        self.plugin_sessions = Some(sessions);
        self
    }

    pub fn app_info(&self) -> &AppInfo {
        &self.app_info
    }

    /// 装配系统通知；未装配时任务编排不发送开始/结束提醒。
    pub fn with_notifier(mut self, notifier: Arc<dyn Notifier>) -> Self {
        self.notifier = Some(notifier);
        self
    }

    pub fn plugin_host_arc(&self) -> Option<Arc<dyn PluginHost>> {
        self.plugin_host.clone()
    }

    pub fn plugin_invoker_arc(&self) -> Option<Arc<dyn PluginInvoker>> {
        self.plugin_invoker.clone()
    }

    pub fn plugin_detail_arc(&self) -> Option<Arc<dyn PluginDetailStore>> {
        self.plugin_detail.clone()
    }

    pub fn file_picker_arc(&self) -> Option<Arc<dyn FilePicker>> {
        self.file_picker.clone()
    }

    pub fn plugin_web_arc(&self) -> Option<Arc<dyn PluginWeb>> {
        self.plugin_web.clone()
    }

    pub fn plugin_widgets_arc(&self) -> Option<Arc<dyn PluginWidgets>> {
        self.plugin_widgets.clone()
    }

    pub fn plugin_sessions_arc(&self) -> Option<Arc<dyn PluginSessions>> {
        self.plugin_sessions.clone()
    }

    pub fn plugin_state_arc(&self) -> Arc<Mutex<PluginPageState>> {
        self.plugin_state.clone()
    }

    pub fn notifier_arc(&self) -> Option<Arc<dyn Notifier>> {
        self.notifier.clone()
    }

    /// 装配插件代理；未装配时代理方法返回与 Kotlin 一致的安全默认值。
    pub fn with_proxy(mut self, proxy: Arc<ProxyService>) -> Self {
        self.proxy = Some(proxy);
        self
    }

    /// 装配键值设置；未装配时 `settings.get` 返回 null、`settings.set` 明确报错。
    pub fn with_settings(mut self, settings: Arc<dyn SettingsStore>) -> Self {
        self.settings = Some(settings);
        self
    }

    /// 装配自动刷新后端；未装配时 `settings.collection` 报不支持。
    pub fn with_collection(mut self, collection: Arc<dyn CollectionBackend>) -> Self {
        self.collection = Some(collection);
        self
    }

    /// 装配读屏开关后端；未装配时 `settings.capture` 报不可用。
    pub fn with_capture(mut self, capture: Arc<dyn CaptureBackend>) -> Self {
        self.capture = Some(capture);
        self
    }

    pub fn db(&self) -> &Db {
        &self.db
    }

    pub fn db_arc(&self) -> Arc<Db> {
        self.db.clone()
    }

    pub fn proxy(&self) -> Option<&ProxyService> {
        self.proxy.as_deref()
    }

    pub fn proxy_arc(&self) -> Option<Arc<ProxyService>> {
        self.proxy.clone()
    }

    pub fn settings_arc(&self) -> Option<Arc<dyn SettingsStore>> {
        self.settings.clone()
    }

    pub fn collection_arc(&self) -> Option<Arc<dyn CollectionBackend>> {
        self.collection.clone()
    }

    pub fn capture_arc(&self) -> Option<Arc<dyn CaptureBackend>> {
        self.capture.clone()
    }
}
