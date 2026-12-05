//! 插件宿主契约（Phase 5.14）。
//!
//! 与 Kotlin `PluginHost` / `PluginInvoker` / `PluginDetailStore` /
//! `PluginWebBackend` / `PluginWidgetsBackend` 一一对应，只保留「宿主需要做什么」，
//! 不把 Android 的 `File`、`Uri`、`PackageManager` 带进核心。
//!
//! 所有实现方都要求 `Send + Sync`：桥处理器可能被多个线程并发调用。
//! 未装配时由服务层按各方法的「未装配分支」返回安全默认，不 panic。

use serde_json::Value;
use std::collections::BTreeMap;

/// 已装插件在界面上要展示的一行。
#[derive(Debug, Clone, Default)]
pub struct PluginSummary {
    pub plugin_id: String,
    pub display_name: String,
    pub package_name: String,
    pub version_name: String,
    pub archive_name: String,
    pub metric_count: i64,
    pub trusted: bool,
    pub signature_hashes: Vec<String>,
    pub needs_login: bool,
}

/// 尚未信任 / 加载失败的包。
#[derive(Debug, Clone, Default)]
pub struct PendingPlugin {
    pub archive_name: String,
    pub package_name: String,
    pub version_name: String,
    pub unsigned: bool,
    pub reason: String,
    pub signature_hashes: Vec<String>,
}

/// 插件安装结果，与 Kotlin `PluginInstallResult` 对应。
#[derive(Debug, Clone)]
pub enum PluginInstallResult {
    Installed { package_name: String, version_name: String },
    Conflict {
        package_name: String,
        incoming_version_name: String,
        existing_version_name: String,
    },
    Failed { reason: String },
}

/// 健康度；`None` 表示还没采集过。
#[derive(Debug, Clone)]
pub enum PluginHealth {
    Healthy,
    Degraded { message: String },
    Broken { message: String },
}

/// 登录态。
#[derive(Debug, Clone)]
pub enum AuthState {
    LoggedIn { account_name: Option<String> },
    Expired { message: Option<String> },
    LoggedOut,
}

/// 一次采集的结果。
#[derive(Debug, Clone)]
pub enum CollectOutcome {
    Success { written: i64 },
    NoData,
    NotLoggedIn,
    Failed { reason: String },
}

/// 登录表单字段。
#[derive(Debug, Clone)]
pub struct LoginField {
    pub name: String,
    pub display_name: String,
    pub secret: bool,
    pub hint: String,
}

/// 一次登录调用的结果。
#[derive(Debug, Clone)]
pub enum LoginResult {
    NeedInput {
        prompt: String,
        fields: Vec<LoginField>,
        captcha_image: Option<String>,
    },
    Success,
    Failure { message: String },
}

/// 插件动作结果。
#[derive(Debug, Clone)]
pub enum ActionResult {
    Done,
    ShowMessage(String),
}

/// 原始条目。
#[derive(Debug, Clone)]
pub struct RawRecord {
    pub timestamp: i64,
    pub value: f64,
    pub detail: String,
}

/// 一个指标的原始记录组。
#[derive(Debug, Clone)]
pub struct PluginRawGroup {
    pub metric_key: String,
    pub display_name: String,
    pub unit: String,
    pub records: Vec<RawRecord>,
}

/// 一段原始数据；`available` 为空表示该插件从没上报过。
#[derive(Debug, Clone, Default)]
pub struct PluginRawPage {
    pub groups: Vec<PluginRawGroup>,
    pub available: Option<(String, String)>,
}

/// 插件网页入口。
///
/// `external` 非空表示 manifest 声明的外部网址（`web.external`）：它不属于插件包，
/// 由宿主用**不挂 sandbox** 的 iframe 直接加载，因此没有引导脚本、也没有桥。
/// 两个字段互斥：有 `external` 时不看 `entry`。
#[derive(Debug, Clone)]
pub struct PluginWebPage {
    pub entry: String,
    pub html: String,
    pub external: Option<String>,
}

/// `http.fetch` 请求；字段与桥参数一一对应。
#[derive(Debug, Clone)]
pub struct PluginWebRequest {
    pub url: String,
    pub method: String,
    pub headers: BTreeMap<String, String>,
    pub body: Option<String>,
    pub timeout_ms: Option<i64>,
}

/// `http.fetch` 结果；非 2xx 仍是 `ok=true`。
#[derive(Debug, Clone)]
pub struct PluginWebResult {
    pub ok: bool,
    pub status: i64,
    pub headers: BTreeMap<String, String>,
    pub body: String,
    pub body_base64: Option<String>,
    pub error: Option<String>,
}

/// 一张可添加到页签的插件卡片。
#[derive(Debug, Clone)]
pub struct PluginWidgetEntry {
    pub plugin_id: String,
    pub plugin_name: String,
    pub widget_id: String,
    pub title: String,
    pub size: String,
}

/// 插件安装与信任（对应 Kotlin `PluginHost`）。
pub trait PluginHost: Send + Sync {
    fn engine_available(&self) -> bool;
    fn refresh(&self) -> Vec<PluginSummary>;
    fn pending(&self) -> Vec<PendingPlugin>;
    fn broken(&self) -> Vec<PendingPlugin>;
    /// `path` 由文件选择器给出；安装不等于信任。
    fn install(&self, path: &str) -> PluginInstallResult;
    fn confirm_overwrite(&self, package_name: &str) -> bool;
    fn discard_staged(&self);
    fn trust(&self, package_name: &str, signature_hashes: &[String]) -> bool;
    fn revoke_trust(&self, plugin_id: &str) -> bool;
    fn uninstall(&self, plugin_id: &str, clear_data: bool) -> bool;
    fn clear_plugin_data(&self, plugin_id: &str) -> bool;
    fn uninstall_pending(&self, archive_name: &str) -> bool;
}

/// 插件业务调用（对应 Kotlin `PluginInvoker`）。
pub trait PluginInvoker: Send + Sync {
    fn health(&self, plugin_id: &str) -> Option<PluginHealth>;
    fn auth_state(&self, plugin_id: &str) -> Option<AuthState>;
    /// 插件详情节点树；无实现或调用失败返回 `None`。
    fn detail_ui(&self, plugin_id: &str) -> Option<Value>;
    /// 插件顶栏卡片（`headerUi()`）；未实现或调用失败返回 `None`。
    fn header_ui(&self, _plugin_id: &str) -> Option<Value> {
        None
    }
    fn collect_now(&self, plugin_id: &str) -> CollectOutcome;
    /// 按指定日期采集一天。
    ///
    /// 回补历史用它逐日推进：每天一次独立调用，调用之间释放插件线程，
    /// 详情页等其它请求可以插进来。默认不支持——未实现的端会被回补服务
    /// 直接拒绝，插件据此回退到自己的分批逻辑，而不是假装成功。
    fn collect_date(&self, _plugin_id: &str, _date: &str) -> CollectOutcome {
        CollectOutcome::Failed {
            reason: "当前端不支持按日采集".to_string(),
        }
    }
    /// 是否支持 [`Self::collect_date`]（回补任务启动前检查）。
    fn supports_collect_date(&self) -> bool {
        false
    }
    fn login(
        &self,
        plugin_id: &str,
        intent: &str,
        values: &BTreeMap<String, String>,
    ) -> LoginResult;
    fn logout(&self, plugin_id: &str);
    fn action(&self, plugin_id: &str, action_id: &str, value: Option<&str>) -> ActionResult;
    fn submit_session(&self, plugin_id: &str, key: &str, text: &str) -> bool;
}

/// 详情页「全部数据」读取。
pub trait PluginDetailStore: Send + Sync {
    fn raw_records(&self, plugin_id: &str, from: Option<&str>, to: &str) -> PluginRawPage;
}

/// 系统文件选择；返回本地路径。
pub trait FilePicker: Send + Sync {
    fn pick_file(&self) -> Option<String>;
}

/// 插件网页入口与受控网络。
pub trait PluginWeb: Send + Sync {
    fn page(&self, plugin_id: &str) -> Option<PluginWebPage>;
    fn fetch(&self, plugin_id: &str, request: &PluginWebRequest) -> PluginWebResult;
}

/// 插件卡片。
pub trait PluginWidgets: Send + Sync {
    fn list_widgets(&self) -> Vec<PluginWidgetEntry>;
    fn tree(&self, plugin_id: &str, widget_id: &str) -> Option<Value>;
    fn action(&self, plugin_id: &str, action_id: &str, value: Option<&str>) -> ActionResult;
    fn submit_session(&self, plugin_id: &str, key: &str, text: &str) -> bool;
}

/// 一条会话消息（宿主把 `ctx.session.emit` 折成静态快照）。
#[derive(Debug, Clone, Default)]
pub struct SessionMessage {
    /// 大写：`USER` / `ASSISTANT` / `SYSTEM`（与 Web 渲染器一致）
    pub role: String,
    pub text: String,
    pub id: String,
    pub turn_id: String,
    pub time_label: Option<String>,
    pub pending: bool,
    pub detail: String,
}

/// 某条会话的当前快照。
#[derive(Debug, Clone, Default)]
pub struct SessionSnapshot {
    pub status: String,
    pub input_enabled: bool,
    pub messages: Vec<SessionMessage>,
}

/// 插件会话能力。
///
/// 详情页里的 `{binding: "session:<key>:<field>"}` 需要宿主把会话状态求值成静态值；
/// 会话本身由宿主在后台调插件的 `sessionStart` 驱动，消息通过 `ctx.session.emit`
/// 推回宿主。两个方法都**不阻塞**：没拿到快照时返回 `None`，前端显示降级提示。
pub trait PluginSessions: Send + Sync {
    /// 确保该 key 的会话已启动/已切换（只投递，不等待网络）。
    fn ensure(&self, plugin_id: &str, key: &str);
    /// 读取当前快照；尚未收到任何事件时返回 `None`。
    fn snapshot(&self, plugin_id: &str, key: &str) -> Option<SessionSnapshot>;
    /// 停掉该插件的会话（切插件、停用、卸载时用）。
    fn stop(&self, plugin_id: &str);
}
