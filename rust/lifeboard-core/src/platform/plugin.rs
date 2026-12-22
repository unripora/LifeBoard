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
    /// provider 声明的数据集；宿主授权界面据此展示可共享的数据
    pub datasets: Vec<PluginDatasetDeclarationSummary>,
    /// consumer 声明的数据集依赖；宿主授权界面据此展示待授权项
    pub consumes: Vec<PluginDatasetConsumptionSummary>,
    /// manifest `actions` 声明的可调用动作；任务编排用它做下拉选择
    pub actions: Vec<PluginActionInfo>,
    /// manifest `logo` 指向的图标（data URI）；未声明或读取失败时为 `None`
    pub logo: Option<String>,
    /// 是否声明了沉浸式页面能力（manifest `contract.surfacePage.v1` 或 `web.external`）
    pub surface_available: bool,
}

/// 插件动作目录项（manifest `actions`）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PluginActionInfo {
    pub id: String,
    pub name: String,
}

/// provider 数据集声明的展示信息（来自 manifest `datasets`）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PluginDatasetDeclarationSummary {
    pub key: String,
    pub schema: i64,
    pub display_name: Option<String>,
}

/// consumer 数据集依赖声明（来自 manifest `consumes`）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PluginDatasetConsumptionSummary {
    pub provider: String,
    pub key: String,
    pub schema: i64,
}

/// 插件实例作用域：同一插件包下的一个账号实例。
///
/// 默认实例的 `instance_id` 固定为空串，升级前的老数据、老调用方都落在它上面；
/// 新实例形如 `inst_` + 12 位十六进制。**作用域不参与 `sourceKey` 格式**，
/// 指标的唯一性由数据库里的 `instanceId` 列保证，插件源码完全零改动。
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct PluginScope {
    /// manifest 里的插件 id（`ctx.pluginId()` 返回的仍是它）
    pub plugin_id: String,
    /// 实例 id；空串表示默认实例
    pub instance_id: String,
}

impl PluginScope {
    pub fn new(plugin_id: impl Into<String>, instance_id: impl Into<String>) -> Self {
        Self {
            plugin_id: plugin_id.into(),
            instance_id: instance_id.into(),
        }
    }

    /// 默认实例作用域（老行为）。
    pub fn plugin(plugin_id: impl Into<String>) -> Self {
        Self {
            plugin_id: plugin_id.into(),
            instance_id: String::new(),
        }
    }

    pub fn is_default(&self) -> bool {
        self.instance_id.is_empty()
    }

    /// 缓存 / 线程 / 路由用的稳定复合键。
    pub fn key(&self) -> String {
        format!("{}#{}", self.plugin_id, self.instance_id)
    }
}

/// 插件的一个存活实例（界面展示与逐实例采集用）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PluginInstanceInfo {
    pub instance_id: String,
    /// 仅用于展示，不参与任何键
    pub label: String,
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
    Failed(String),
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

/// 页面查询用途。
///
/// `view` 是历史行为：manifest `web.external` → 包内页面，不调用插件运行时；
/// `surface` 才允许插件在运行时决定地址（后端地址随用户配置变化）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PagePurpose {
    View,
    Surface,
}

impl PagePurpose {
    /// 缺省与未知值都按 `view` 处理，保证旧调用方行为不变。
    pub fn parse(value: Option<&str>) -> Self {
        match value {
            Some("surface") => PagePurpose::Surface,
            _ => PagePurpose::View,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            PagePurpose::View => "view",
            PagePurpose::Surface => "surface",
        }
    }
}

/// 插件网页入口。
///
/// `external` 非空表示外部网址（manifest `web.external` 或 surface 运行时钩子）：
/// 它不属于插件包，由宿主用**不挂 sandbox** 的 iframe 直接加载，因此没有引导脚本、
/// 也没有桥。两个字段互斥：有 `external` 时不看 `entry`。
#[derive(Debug, Clone)]
pub struct PluginWebPage {
    pub entry: String,
    pub html: String,
    pub external: Option<String>,
    /// 包内容摘要：解析快照与 skin 授权绑定使用；平台未提供时为空。
    pub package_fingerprint: Option<String>,
    /// skin 声明摘要（M3 起使用）；平台未提供时为空。
    pub skin_declaration_digest: Option<String>,
    /// manifest `surface.effects` 的已校验 JSON（M8）；未声明为 `None`。
    pub surface_effects: Option<Value>,
    /// manifest `surface.chrome` 的已校验 JSON（M8）；未声明为 `None`。
    pub surface_chrome: Option<Value>,
    /// manifest `httpAllowlist`：核心复验外部地址时使用的声明；未声明为空。
    ///
    /// 只有命中这里的公网域名才允许进入沉浸页，私网地址不受影响。
    pub http_allowlist: Vec<String>,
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
    /// 卡片所属账号实例；空串表示默认实例
    pub instance_id: String,
    /// 实例展示名（通常为账号名），仅用于界面
    pub instance_label: String,
    pub plugin_name: String,
    pub widget_id: String,
    pub title: String,
    pub size: String,
}

/// 插件安装与信任（对应 Kotlin `PluginHost`）。
pub trait PluginHost: Send + Sync {
    fn engine_available(&self) -> bool;
    fn refresh(&self) -> Vec<PluginSummary>;
    /// 单插件查询（详情页用）：避免为了找一条记录做全量盘点。
    ///
    /// 默认实现退回 `refresh()`，宿主有能力时应覆盖为按 `pluginId` 的单条读取。
    fn find(&self, plugin_id: &str) -> Option<PluginSummary> {
        self.refresh()
            .into_iter()
            .find(|item| item.plugin_id == plugin_id)
    }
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
    /// 该插件当前活着的实例；默认实例固定排在第一个。
    ///
    /// 未实现（老宿主或未升级的端）时只返回默认实例，行为等同单账号。
    fn instances(&self, _plugin_id: &str) -> Vec<PluginInstanceInfo> {
        vec![PluginInstanceInfo::default()]
    }

    /// 新建账号实例。`label` 为空时由宿主生成「账号 N」。
    ///
    /// 返回 `None` 表示宿主不支持多实例（老端）。默认实例不可重复创建。
    fn create_instance(&self, _plugin_id: &str, _label: &str) -> Option<PluginInstanceInfo> {
        None
    }

    /// 实例改名。label 只影响展示，不动任何历史数据。
    fn rename_instance(&self, _plugin_id: &str, _instance_id: &str, _label: &str) -> bool {
        false
    }

    /// 软删实例：停止采集，历史指标保留。默认实例不可删除。
    fn delete_instance(&self, _plugin_id: &str, _instance_id: &str) -> bool {
        false
    }
}

/// `ctx.task.run` 的请求：插件声明要跑什么，宿主负责按批调 `taskStep`。
#[derive(Debug, Clone, Default)]
pub struct PluginTaskRunRequest {
    /// 插件自定义任务类型（如 `sync-bills`），`taskStep` 据此分支
    pub kind: String,
    /// 任务环标题，≤ 40 字由调用方保证
    pub title: String,
    /// 总量；`None` 表示未知（进度只显示已处理数）
    pub total: Option<i64>,
    /// 单位，如「条」「张」
    pub unit: Option<String>,
    /// 起始游标；缺省由插件在 `taskStep` 里自行初始化
    pub cursor: Option<String>,
    /// 单批时间预算（毫秒）；插件应在此预算内返回
    pub budget_ms: u32,
}

/// 任务状态快照（`ctx.task.status`）。
#[derive(Debug, Clone, Default)]
pub struct PluginTaskStatus {
    pub id: i64,
    pub running: bool,
    pub done: i64,
    pub total: Option<i64>,
    pub message: Option<String>,
    pub failed: bool,
    pub cancelled: bool,
}

/// 宿主调用插件 `taskStep` 的请求。
#[derive(Debug, Clone, Default)]
pub struct PluginTaskStepRequest {
    pub task_id: i64,
    pub kind: String,
    pub cursor: String,
    pub done: i64,
    pub total: Option<i64>,
    pub budget_ms: u32,
}

/// 插件 `taskStep` 的返回值；只做本次透传，游标以插件落盘值为准。
#[derive(Debug, Clone, Default)]
pub struct PluginTaskStepResult {
    pub cursor: Option<String>,
    pub done: Option<i64>,
    pub message: Option<String>,
    pub finished: bool,
    pub failed: bool,
}

/// 插件业务调用（对应 Kotlin `PluginInvoker`）。
///
/// 所有方法都带 [`PluginScope`]：同一份插件包可以被多个账号实例各跑一份，
/// 凭据、运行槽位、会话与指标都按作用域隔离。默认实例 `instance_id = ""`。
pub trait PluginInvoker: Send + Sync {
    fn health(&self, scope: &PluginScope) -> Option<PluginHealth>;
    fn auth_state(&self, scope: &PluginScope) -> Option<AuthState>;
    /// 插件详情节点树；无实现或调用失败返回 `None`。
    fn detail_ui(&self, scope: &PluginScope) -> Option<Value>;
    /// 插件顶栏卡片（`headerUi()`）；未实现或调用失败返回 `None`。
    fn header_ui(&self, _scope: &PluginScope) -> Option<Value> {
        None
    }
    fn collect_now(&self, scope: &PluginScope) -> CollectOutcome;
    /// 按指定日期采集一天。
    ///
    /// 回补历史用它逐日推进：每天一次独立调用，调用之间释放插件线程，
    /// 详情页等其它请求可以插进来。默认不支持——未实现的端会被回补服务
    /// 直接拒绝，插件据此回退到自己的分批逻辑，而不是假装成功。
    fn collect_date(&self, _scope: &PluginScope, _date: &str) -> CollectOutcome {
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
        scope: &PluginScope,
        intent: &str,
        values: &BTreeMap<String, String>,
    ) -> LoginResult;
    fn logout(&self, scope: &PluginScope);
    fn action(&self, scope: &PluginScope, action_id: &str, value: Option<&str>) -> ActionResult;
    fn submit_session(&self, scope: &PluginScope, key: &str, text: &str) -> bool;

    /// 宿主驱动任务的一步：调用插件导出的 `taskStep`。
    ///
    /// 默认不支持；未实现的端由 `ctx.task.run` 直接拒绝，
    /// 插件据此回退到「详情页进度环 + 小批量动作」。
    fn task_step(
        &self,
        _scope: &PluginScope,
        _request: &PluginTaskStepRequest,
    ) -> Result<PluginTaskStepResult, String> {
        Err("当前端不支持插件后台任务".to_string())
    }

    /// 任务开始：平台可在此为任务准备独立于交互的运行时。
    fn task_started(&self, _scope: &PluginScope, _task_id: i64) {}

    /// 任务结束（完成/失败/取消）：平台应释放任务专用运行时。
    fn task_finished(&self, _scope: &PluginScope, _task_id: i64) {}

    /// 是否支持 [`Self::task_step`]（`ctx.task.run` 启动前检查）。
    fn supports_task_step(&self) -> bool {
        false
    }
}

/// 详情页「全部数据」读取。
pub trait PluginDetailStore: Send + Sync {
    fn raw_records(
        &self,
        scope: &PluginScope,
        from: Option<&str>,
        to: &str,
    ) -> PluginRawPage;
}

/// 系统文件选择；返回本地路径。
pub trait FilePicker: Send + Sync {
    fn pick_file(&self) -> Option<String>;
}

/// 插件网页入口与受控网络。
pub trait PluginWeb: Send + Sync {
    /// 旧式查询：等价于 `page_for(plugin_id, "", PagePurpose::View, 0)`。
    fn page(&self, plugin_id: &str) -> Option<PluginWebPage>;

    /// 按用途与实例查询页面。
    ///
    /// 默认实现只认旧式 `page`，让尚未接入运行时钩子的端保持原行为；
    /// 支持 surface 的端必须覆盖本方法，不能以同名默认实现冒充支持。
    fn page_for(
        &self,
        plugin_id: &str,
        _instance_id: &str,
        _purpose: PagePurpose,
        _budget_ms: u32,
    ) -> Option<PluginWebPage> {
        self.page(plugin_id)
    }

    /// 带站内位置的页面查询。
    ///
    /// `route` 为空时语义与 `page_for` 完全一致；非空时交给插件
    /// `webPage(route)` 拼进返回地址。默认实现忽略 `route`，
    /// 让只接了 `page_for` 的端保持原行为而不是报错。
    fn page_for_route(
        &self,
        plugin_id: &str,
        instance_id: &str,
        purpose: PagePurpose,
        budget_ms: u32,
        _route: &str,
    ) -> Option<PluginWebPage> {
        self.page_for(plugin_id, instance_id, purpose, budget_ms)
    }

    /// 运行期配置：调用插件导出的 `webConfig(instanceId)`。
    ///
    /// 默认返回 `None`，表示该端没有接入运行期配置；插件未实现、未信任、
    /// 超时或返回非法值同样应折成 `None`，由服务层统一换算成 `config: null`。
    fn config(&self, _scope: &PluginScope, _budget_ms: u32) -> Option<Value> {
        None
    }

    /// 受控请求：Cookie 会话按作用域隔离，两个账号互不可见。
    fn fetch(&self, scope: &PluginScope, request: &PluginWebRequest) -> PluginWebResult;
}

/// 插件卡片。
pub trait PluginWidgets: Send + Sync {
    fn list_widgets(&self) -> Vec<PluginWidgetEntry>;
    fn tree(&self, scope: &PluginScope, widget_id: &str) -> Option<Value>;
    fn action(&self, scope: &PluginScope, action_id: &str, value: Option<&str>) -> ActionResult;
    fn submit_session(&self, scope: &PluginScope, key: &str, text: &str) -> bool;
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
    /// 确保该作用域的会话已启动/已切换（只投递，不等待网络）。
    fn ensure(&self, scope: &PluginScope, key: &str);
    /// 读取当前快照；尚未收到任何事件时返回 `None`。
    fn snapshot(&self, scope: &PluginScope, key: &str) -> Option<SessionSnapshot>;
    /// 停掉该实例的会话（切插件、停用、卸载时用）。
    fn stop(&self, scope: &PluginScope);
    /// 停掉该插件的全部实例会话（撤销信任/卸载用）。
    fn stop_plugin(&self, _plugin_id: &str) {}
}
