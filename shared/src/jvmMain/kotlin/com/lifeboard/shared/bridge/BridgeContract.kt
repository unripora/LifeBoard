package com.lifeboard.shared.bridge

/**
 * 桥接协议的唯一事实来源（M1）。
 *
 * 方法名、事件名只在这里定义一次。桌面壳（CefMessageRouter）与安卓壳
 * （JavascriptInterface）都从这里取字符串，TS 侧 `web/src/bridge/types.ts`
 * 也必须与之逐项对齐——改协议时三处一起改。
 *
 * ## 命名约定
 *
 * `域.动作`：域是 app / settings / panel / plugin，动作是动词。
 * 事件名用过去式（`plugin.changed`），表示「已经发生了什么」。
 *
 * ## 实现状态
 *
 * [IMPLEMENTED] 之外的方法已在协议里预留，但处理器尚未注册（dispatch 会返回
 * `METHOD_NOT_FOUND`）。`plugin.detail` / `plugin.action` 依赖详情页的
 * 数据形状（时间范围、动作载荷），随 M5 一起定，避免提前定协议后返工。
 */
object BridgeContract {

    // ───────── 方法 ─────────

    const val APP_INFO = "app.info"
    const val SETTINGS_GET = "settings.get"
    const val SETTINGS_SET = "settings.set"
    const val PANEL_LIST = "panel.list"

    /** 页签增删改（M5）。写库后前端重新拉 `panel.list` */
    const val PANEL_TAB_CREATE = "panel.tab.create"
    const val PANEL_TAB_RENAME = "panel.tab.rename"
    const val PANEL_TAB_DELETE = "panel.tab.delete"
    const val PANEL_TAB_MOVE = "panel.tab.move"
    const val PANEL_TAB_ENABLED = "panel.tab.enabled"

    /** 面板读数（M5b-A）：任务行、得分、本周与指标卡读数一次取回 */
    const val PANEL_OVERVIEW = "panel.overview"

    /** 可添加到指标卡的数据源与指标（M5b-A） */
    const val PANEL_METRIC_SOURCES = "panel.metric.sources"

    /** 卡片增删改与排序（M5b-B）。写库后前端重新拉 `panel.list` 与 `panel.overview` */
    const val PANEL_CARD_ADD = "panel.card.add"
    const val PANEL_CARD_DELETE = "panel.card.delete"
    const val PANEL_CARD_ENABLED = "panel.card.enabled"
    const val PANEL_CARD_MOVE = "panel.card.move"
    const val PANEL_CARD_MOVE_TAB = "panel.card.moveTab"
    const val PANEL_CARD_CONFIG = "panel.card.config"

    /** 指标卡换源（S2）：保留卡片位置，只改绑定 */
    const val PANEL_CARD_REBIND = "panel.card.rebind"

    /** 页签被删空/全隐藏时恢复默认（S2） */
    const val PANEL_TAB_RESTORE = "panel.tab.restore"

    /** 任务交互与任务编辑页（M5b-C） */
    const val PANEL_TASK_GET = "panel.task.get"
    const val PANEL_TASK_SAVE = "panel.task.save"
    const val PANEL_TASK_DELETE = "panel.task.delete"
    const val PANEL_TASK_ENABLED = "panel.task.enabled"
    const val PANEL_TASK_MARK_DONE = "panel.task.markDone"
    const val PANEL_TASK_REEVALUATE = "panel.task.reevaluate"
    const val PANEL_TASK_SOURCES = "panel.task.sources"
    const val PANEL_RULE_LIST = "panel.rule.list"

    /** 图表卡数据与可画序列（M5b-D） */
    const val PANEL_CHART_DATA = "panel.chart.data"
    const val PANEL_CHART_SOURCES = "panel.chart.sources"

    /** 插件卡片与节点树（M5b-E）。`plugin.action` 供卡片内交互回传 */
    const val PANEL_WIDGET_LIST = "panel.widget.list"
    const val PANEL_WIDGET_TREE = "panel.widget.tree"

    const val PLUGIN_LIST = "plugin.list"

    /** 插件列表页（M5c-1）：已装行带健康度/登录态，外加安装、信任、启停、卸载、同步、登录 */
    const val PLUGIN_PAGE = "plugin.page"
    const val PLUGIN_INSTALL = "plugin.install"
    const val PLUGIN_OVERWRITE = "plugin.overwrite"
    const val PLUGIN_TRUST = "plugin.trust"
    const val PLUGIN_DELETE_PENDING = "plugin.deletePending"
    const val PLUGIN_ENABLED = "plugin.enabled"
    const val PLUGIN_UNINSTALL = "plugin.uninstall"
    const val PLUGIN_CLEAR_DATA = "plugin.clearData"
    const val PLUGIN_SYNC = "plugin.sync"
    const val PLUGIN_AUTH = "plugin.auth"

    /** 插件详情（M5c-2）：信息 + 插件节点树 */
    const val PLUGIN_DETAIL = "plugin.detail"

    /** 插件详情「全部数据」（M5c-2） */
    const val PLUGIN_DETAIL_RAW = "plugin.detail.raw"

    /** 插件详情「区块顺序」设置（S2）：默认 / 自定义 */
    const val PLUGIN_DETAIL_ORDER_GET = "plugin.detail.order.get"
    const val PLUGIN_DETAIL_ORDER_SET = "plugin.detail.order.set"

    /** 插件顶栏/通知卡片（E4）：聚合已信任插件的 `headerUi()` */
    const val PLUGIN_HEADER_LIST = "plugin.header.list"

    /** 插件卡片内交互（M5b-E）；详情页交互随 M5c 一起接入 */
    const val PLUGIN_ACTION = "plugin.action"

    /** 把输入投给插件的会话源（M6，chat composer） */
    const val PLUGIN_SESSION_SUBMIT = "plugin.session.submit"

    /**
     * 插件的网页入口（M7）。
     *
     * 宿主读取包内 `web/index.html`，把同包的相对 css/js/图片内联后返回，
     * 前端注入引导脚本放进 `sandbox="allow-scripts"` 的 iframe。
     * 没有网页入口时 `available=false`，前端回落到节点协议渲染。
     */
    const val PLUGIN_WEB_PAGE = "plugin.web.page"

    /**
     * 插件的运行期配置（M7）。
     *
     * 宿主带超时调用插件导出的 `webConfig(instanceId)`，把结果注入插件 iframe
     * 的 `init` 消息，页面通过 `window.lifeboard.config` 读取。未实现、未信任、
     * 超时或超 64 KiB 时 `config` 为 `null`，详情页照常加载。
     */
    const val PLUGIN_WEB_CONFIG = "plugin.web.config"

    /**
     * 代理网络请求（M7，D9 路线 c' 第一阶段）。
     *
     * **没有本地端口**：iframe 里的 `fetch` 由宿主前端转发到这里，再按插件
     * manifest 的域名白名单发出。`pluginId` 由宿主前端强制填写。
     */
    const val HTTP_FETCH = "http.fetch"

    // ───────── 本地代理端口（M7b） ─────────

    /** 代理状态：是否启用、绑定地址、实际端口、是否需要二次确认 */
    const val PLUGIN_PROXY_STATUS = "plugin.proxy.status"

    /** 启用 / 停用 / 改绑定地址与端口；返回最新状态 */
    const val PLUGIN_PROXY_CONFIGURE = "plugin.proxy.configure"

    /** 单个插件的代理令牌；`rotate=true` 重新生成 */
    const val PLUGIN_PROXY_TOKEN = "plugin.proxy.token"

    /** 最近的出站请求审计，新的在前 */
    const val PLUGIN_PROXY_AUDIT = "plugin.proxy.audit"

    /** 读插件白名单：manifest 原值、覆盖值、生效值 */
    const val PLUGIN_PROXY_ALLOWLIST = "plugin.proxy.allowlist"

    /** 写覆盖白名单；`reset=true` 删除覆盖、回到 manifest */
    const val PLUGIN_PROXY_ALLOWLIST_SET = "plugin.proxy.allowlist.set"

    // ───────── 设置页子页（M5d） ─────────

    /** 数据源自动刷新周期（读 / 写） */
    const val SETTINGS_COLLECTION = "settings.collection"
    const val SETTINGS_COLLECTION_SET = "settings.collection.set"

    /** 读屏采集偏好（读 / 写）；桌面端 available=false */
    const val SETTINGS_CAPTURE = "settings.capture"
    const val SETTINGS_CAPTURE_SET = "settings.capture.set"

    /** 关于页的应用图标，返回 `{dataUri}` */
    const val APP_ICON = "app.icon"

    // ───────── 原生能力桥（M9） ─────────

    /** 系统能力自检：通知、通知使用权、无障碍、LSPosed 等 */
    const val APP_NATIVE_STATUS = "app.native.status"

    /** 跳某项对应的系统设置页；不支持跳转的项返回 false */
    const val APP_NATIVE_OPEN = "app.native.open"

    /**
     * 扫码（QCBookLog M1）。
     *
     * 打开平台扫码界面，返回 `{code}`；用户取消时 `code` 为 null。
     * 权限被拒等失败走桥的统一错误响应，不在结果里造假值。
     */
    const val BARCODE_SCAN = "barcode.scan"

    /** 数据源状态卡「去授权」：actionKey 由探测器发出，宿主原样转交 */
    const val PANEL_SOURCE_HEALTH_OPEN = "panel.sourceHealth.open"

    /** 运行日志：分页 / 导出 / 清空 */
    const val LOG_PAGE = "log.page"
    const val LOG_EXPORT = "log.export"
    const val LOG_CLEAR = "log.clear"

    // ───────── 后台任务（S1） ─────────

    /**
     * 后台任务快照。
     *
     * 任务指示环据此决定是否旋转，点击后展开进行中与最近完成的任务。
     * 只读：任务由各自的业务入口登记，前端不负责发起或取消。
     */
    const val APP_TASKS = "app.tasks"

    /** 取消一个后台任务（`{taskId}`）；只置标志，由任务在下一个检查点退出 */
    const val APP_TASK_CANCEL = "app.task.cancel"

    // ───────── 规则页（S3） ─────────

    /** 规则列表：按应用分组、今日计数、授权状态、可引用数据源 */
    const val RULES_PAGE = "rules.page"

    /** 「选择应用」的候选（AppCatalog） */
    const val RULES_APPS = "rules.apps"

    /** 启用 / 停用、删除、清空今日计数 */
    const val RULES_TOGGLE = "rules.toggle"
    const val RULES_DELETE = "rules.delete"
    const val RULES_CLEAR_TODAY = "rules.clearToday"

    /** 重新检查通知监听 / 无障碍授权 */
    const val RULES_PERMISSIONS_REFRESH = "rules.permissions.refresh"

    /** 编辑页初值与保存；`source.create` 新建自建数据源 */
    const val RULES_EDIT = "rules.edit"
    const val RULES_SAVE = "rules.save"
    const val RULES_SOURCE_CREATE = "rules.source.create"

    // ───────── 趋势页（S4） ─────────

    /** 趋势报表：`{range: WEEK|MONTH}`，返回汇总、每日、任务排行与屏幕时长 */
    const val TREND_PAGE = "trend.page"

    // ───────── 指标页（S5） ─────────

    /** 三组指标与当天读数 */
    const val METRICS_PAGE = "metrics.page"

    /** 新建自定义指标；`{name, bucket}` */
    const val METRICS_CREATE = "metrics.create"

    // ───────── 提醒自检页（S5） ─────────

    /** 权限状态与当前任务 */
    const val REMIND_STATUS = "remind.status"

    /** 测试动作：`{action: create|trigger|clear, level?, taskId?}` */
    const val REMIND_TEST = "remind.test"

    // ───────── 通知源调试与 IPC 自检（1.2） ─────────

    /** 通知源调试页：采集通道授权状态 + 最近的原始流水 */
    const val NOTICE_DEBUG_PAGE = "notice.debug.page"

    /** 清空原始流水（只清校准数据） */
    const val NOTICE_RAW_CLEAR = "notice.raw.clear"

    /** 用给定文本跑该应用启用规则的匹配测试，不写库 */
    const val NOTICE_MATCH_TEST = "notice.match.test"

    /** IPC 双通道自检：`{action: status|write|queue}`，返回 `{available, lines}` */
    const val APP_IPC_DEBUG = "app.ipc.debug"

    // ───────── 事件（宿主 → 前端） ─────────

    /** 插件盘面变化（安装、卸载、信任变更） */
    const val EVENT_PLUGIN_CHANGED = "plugin.changed"

    /** 插件运行期事件（M7）。
     *
     * 目前由桥层在 `plugin.action` 成功后发出，用于验证「宿主 → 壳 → 前端 →
     * iframe」这条通道；QuickJS 侧 `ctx.live` 接入后复用同一事件名与信封。
     */
    const val EVENT_PLUGIN_LIVE = "plugin.live"

    /**
     * 宿主要求前端跳转（M9）。
     *
     * payload 形如 `{route:"/plugins/<id>"}`。首个用途是通知点击直达插件详情：
     * 点击发生在 Activity 层，页面可能还没加载完，所以由壳在页面就绪后补推。
     */
    const val EVENT_APP_NAVIGATE = "app.navigate"

    /** 已实现并可被 dispatch 的方法集合。测试据此断言注册完整性 */
    val IMPLEMENTED: Set<String> = linkedSetOf(
        APP_INFO,
        SETTINGS_GET,
        SETTINGS_SET,
        PANEL_LIST,
        PANEL_TAB_CREATE,
        PANEL_TAB_RENAME,
        PANEL_TAB_DELETE,
        PANEL_TAB_MOVE,
        PANEL_TAB_ENABLED,
        PANEL_OVERVIEW,
        PANEL_METRIC_SOURCES,
        PANEL_CARD_ADD,
        PANEL_CARD_DELETE,
        PANEL_CARD_ENABLED,
        PANEL_CARD_MOVE,
        PANEL_CARD_MOVE_TAB,
        PANEL_CARD_CONFIG,
        PANEL_CARD_REBIND,
        PANEL_TAB_RESTORE,
        PANEL_TASK_GET,
        PANEL_TASK_SAVE,
        PANEL_TASK_DELETE,
        PANEL_TASK_ENABLED,
        PANEL_TASK_MARK_DONE,
        PANEL_TASK_REEVALUATE,
        PANEL_TASK_SOURCES,
        PANEL_RULE_LIST,
        PANEL_CHART_DATA,
        PANEL_CHART_SOURCES,
        PANEL_WIDGET_LIST,
        PANEL_WIDGET_TREE,
        PLUGIN_HEADER_LIST,
        PLUGIN_ACTION,
        PLUGIN_SESSION_SUBMIT,
        PLUGIN_WEB_PAGE,
        PLUGIN_WEB_CONFIG,
        HTTP_FETCH,
        PLUGIN_PROXY_STATUS,
        PLUGIN_PROXY_CONFIGURE,
        PLUGIN_PROXY_TOKEN,
        PLUGIN_PROXY_AUDIT,
        PLUGIN_PROXY_ALLOWLIST,
        PLUGIN_PROXY_ALLOWLIST_SET,
        PLUGIN_LIST,
        PLUGIN_PAGE,
        PLUGIN_INSTALL,
        PLUGIN_OVERWRITE,
        PLUGIN_TRUST,
        PLUGIN_DELETE_PENDING,
        PLUGIN_ENABLED,
        PLUGIN_UNINSTALL,
        PLUGIN_CLEAR_DATA,
        PLUGIN_SYNC,
        PLUGIN_AUTH,
        PLUGIN_DETAIL,
        PLUGIN_DETAIL_RAW,
        PLUGIN_DETAIL_ORDER_GET,
        PLUGIN_DETAIL_ORDER_SET,
        SETTINGS_COLLECTION,
        SETTINGS_COLLECTION_SET,
        SETTINGS_CAPTURE,
        SETTINGS_CAPTURE_SET,
        APP_ICON,
        APP_NATIVE_STATUS,
        APP_NATIVE_OPEN,
        BARCODE_SCAN,
        PANEL_SOURCE_HEALTH_OPEN,
        LOG_PAGE,
        LOG_EXPORT,
        LOG_CLEAR,
        APP_TASKS,
        APP_TASK_CANCEL,
        RULES_PAGE,
        RULES_APPS,
        RULES_TOGGLE,
        RULES_DELETE,
        RULES_CLEAR_TODAY,
        RULES_PERMISSIONS_REFRESH,
        RULES_EDIT,
        RULES_SAVE,
        RULES_SOURCE_CREATE,
        TREND_PAGE,
        METRICS_PAGE,
        METRICS_CREATE,
        REMIND_STATUS,
        REMIND_TEST,
        NOTICE_DEBUG_PAGE,
        NOTICE_RAW_CLEAR,
        NOTICE_MATCH_TEST,
        APP_IPC_DEBUG,
    )
}
