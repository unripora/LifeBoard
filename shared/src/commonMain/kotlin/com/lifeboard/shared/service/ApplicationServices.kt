package com.lifeboard.shared.service

import com.lifeboard.plugin.api.PluginNode
import com.lifeboard.shared.panel.PanelScope
import com.lifeboard.shared.panel.TaskEditService
import com.lifeboard.shared.platform.AppCatalog
import com.lifeboard.shared.platform.AppIconProvider
import com.lifeboard.shared.platform.AppInfo
import com.lifeboard.shared.platform.BarcodeScanner
import com.lifeboard.shared.platform.CaptureBackend
import com.lifeboard.shared.platform.CollectionBackend
import com.lifeboard.shared.platform.FilePicker
import com.lifeboard.shared.platform.IpcDebugBackend
import com.lifeboard.shared.platform.NativeStatusBackend
import com.lifeboard.shared.platform.NativeStatusDto
import com.lifeboard.shared.platform.PluginDetailStore
import com.lifeboard.shared.platform.PluginHost
import com.lifeboard.shared.platform.PluginInvoker
import com.lifeboard.shared.platform.PluginList
import com.lifeboard.shared.platform.PluginWebBackend
import com.lifeboard.shared.platform.PluginWebFetchRequest
import com.lifeboard.shared.platform.PluginWidgetsBackend
import com.lifeboard.shared.platform.RemindBackend
import com.lifeboard.shared.platform.RulesBackend
import com.lifeboard.shared.platform.ScreenTimeBackend
import com.lifeboard.shared.platform.SettingsStore
import com.lifeboard.shared.platform.SourceHealthProbe
import com.lifeboard.shared.platform.TextFileExporter
import com.lifeboard.shared.plugin.LoginUiDto
import com.lifeboard.shared.plugin.PluginDetailDto
import com.lifeboard.shared.plugin.PluginInstallResultDto
import com.lifeboard.shared.plugin.PluginPageDto
import com.lifeboard.shared.plugin.PluginPageService
import com.lifeboard.shared.plugin.PluginRawDto
import com.lifeboard.shared.repository.DashboardStore
import com.lifeboard.shared.repository.LogStore
import com.lifeboard.shared.repository.RuleStore
import com.lifeboard.shared.settings.CaptureSettingsDto
import com.lifeboard.shared.settings.CollectionSettingsDto
import com.lifeboard.shared.settings.SettingsExtraService

/**
 * Application Service 层（M-pre）。
 *
 * ## 为什么不复用 ViewModel
 *
 * 17 个 ViewModel 暴露的是**为 Compose 组装好的 UiState**（文案、样式状态已在
 * Kotlin 侧算完）。Web 前端需要领域数据自行组装，复用 ViewModel 会迫使前端
 * 接受 Compose 的 UI 模型。所以桥接实现落在这一层：复用 Store 与平台能力，
 * 不复用 ViewModel。
 *
 * ## 方法名与桥接协议对齐
 *
 * 每个公开方法都对应 `bridge-contract` 里的一个方法（M1）：
 * `app.info` / `settings.get` / `settings.set` / `panel.list` / `plugin.list`。
 * 这一层只做「取数与写入」，不含任何 UI 状态。
 *
 * ## 为什么是 facade
 *
 * 单文件曾膨胀到千行（违反项目「单文件 ≤500 行」硬规则），现已按业务边界拆成
 * [PanelService]（面板页签与卡片）、[PluginRuntimeService]（插件运行时能力）、
 * [SettingsService]（应用信息与设置）与本类仍直接持有的任务、插件页、日志子服务。
 * 这里保留全部原方法签名并原样委托，`ApplicationBridge` 与壳层无需任何改动。
 *
 * ## 与 Compose 的关系
 *
 * 纯 Kotlin，不 import 任何 `androidx.compose.*`。Compose 壳与 Web 壳
 * 都通过注入的同一份依赖构造它。
 *
 * @param settings 键值配置
 * @param info 只读运行环境信息
 * @param dashboardStore 页签与卡片的读写
 * @param pluginHost 插件宿主
 * @param panelScope 面板业务层入口；未装配（纯测试环境）时 `panel.overview` 返回不可用
 * @param sourceHealth 数据源健康度探测；未装配时断源列表为空
 */
class ApplicationServices(
    private val settings: SettingsStore,
    private val info: AppInfo,
    private val dashboardStore: DashboardStore,
    private val pluginHost: PluginHost,
    private val panelScope: PanelScope? = null,
    private val sourceHealth: SourceHealthProbe? = null,
    /** 包名 → 应用名；未装配时规则分组退回包名。见 `TaskEditService.ruleGroups` */
    private val appLabelResolver: (suspend (String) -> String)? = null,
    /** 插件卡片能力；未装配时 `panel.widget.list/tree` 返回空，`plugin.action` 返回失败 */
    private val widgets: PluginWidgetsBackend? = null,
    /** 选文件（插件安装）；未装配时 `plugin.install` 返回失败 */
    private val filePicker: FilePicker? = null,
    /** 插件业务调用（登录/同步/健康度）；未装配时列表行不带健康度与登录态 */
    private val pluginInvoker: PluginInvoker? = null,
    /** 详情页读原始条目；未装配时「全部数据」为空 */
    private val pluginDetailStore: PluginDetailStore? = null,
    /** 数据源自动刷新周期（M5d）；未装配时采集页显示「不支持」 */
    private val collection: CollectionBackend? = null,
    /** 读屏采集偏好（M5d）；未装配时关于页与采集页隐藏灭屏开关 */
    private val capture: CaptureBackend? = null,
    /** 应用图标（M5d）；未装配时关于页退首字母占位 */
    private val appIcon: AppIconProvider? = null,
    /** 日志导出（M5d）；未装配时日志页不画导出按钮 */
    private val textExporter: TextFileExporter? = null,
    /** 运行日志读写（M5d）；未装配时日志页为空 */
    private val logStore: LogStore? = null,
    /** 插件网页入口与代理网络（M7）；未装配时前端回落到节点协议 */
    private val web: PluginWebBackend? = null,
    /** 系统级能力自检（M9）；未装配时状态页返回「当前平台没有」 */
    private val nativeStatus: NativeStatusBackend? = null,
    /** 规则与自建源（S3）；未装配时规则页为空、写入失败 */
    private val ruleStore: RuleStore? = null,
    /** 规则页的授权状态与今日计数（S3）；未装配时恒为 false / 0 */
    private val rulesBackend: RulesBackend? = null,
    /** 应用标识 → 显示名（S3）；未装配时退回标识符本身 */
    private val appCatalog: AppCatalog? = null,
    /** 屏幕使用时长（S4）；未装配时趋势页不画时长块 */
    private val screenTime: ScreenTimeBackend? = null,
    /** 提醒自检能力（S5）；未装配时提醒页所有动作返回「当前平台没有」 */
    private val remind: RemindBackend? = null,
    /** IPC 双通道自检（1.2）；未装配时自检页返回不可用 */
    private val ipcDebug: IpcDebugBackend? = null,
    /** 条码扫描（QCBookLog M1）；未装配时 `barcode.scan` 返回「当前平台不支持」 */
    val barcodeScanner: BarcodeScanner? = null,
) {

    /** 面板页签与卡片（从本类拆出） */
    private val panelService: PanelService by lazy {
        PanelService(dashboardStore, panelScope, sourceHealth)
    }

    /** 插件运行时能力（从本类拆出） */
    private val pluginRuntimeService: PluginRuntimeService by lazy {
        PluginRuntimeService(widgets, web, pluginHost, pluginInvoker)
    }

    /** 应用信息与设置（从本类拆出） */
    private val settingsService: SettingsService by lazy {
        SettingsService(settings, info, nativeStatus, sourceHealth)
    }

    /** 设置页采集/关于服务（M5d） */
    private val settingsExtraService: SettingsExtraService by lazy {
        SettingsExtraService(collection, capture, appIcon)
    }

    /** 运行日志服务（M5d） */
    private val logService: LogService by lazy {
        LogService(logStore, info, textExporter)
    }

    /** 后台任务快照（S1）：直接读进程级 `TaskCenter`，不持第二份状态 */
    private val taskService: TaskService by lazy { TaskService() }

    /** 规则页与编辑页（S3） */
    private val rulesService: RulesService by lazy {
        RulesService(ruleStore, rulesBackend, appCatalog)
    }

    /** 趋势页（S4）：复用 TaskRepository 的查询口径 */
    private val trendService: TrendService by lazy {
        TrendService(panelScope, screenTime)
    }

    /** 指标页（S5） */
    private val metricsService: MetricsService by lazy { MetricsService(panelScope) }

    /** 提醒自检页（S5） */
    private val remindService: RemindService by lazy { RemindService(remind) }

    /** 诊断页（1.2）：通知源调试与 IPC 自检 */
    private val diagnosticsService: DiagnosticsService by lazy {
        DiagnosticsService(ruleStore, rulesBackend, ipcDebug)
    }

    /** 插件列表页服务；把状态机从本文件移出去，避免继续膨胀 */
    private val pluginPageService: PluginPageService by lazy {
        PluginPageService(pluginHost, pluginInvoker, filePicker, pluginDetailStore)
    }

    /** 任务编辑服务；面板后端未装配时为 null，各方法自行给降级结果 */
    private fun taskService(): TaskEditService? =
        panelScope?.let { TaskEditService(it, appLabelResolver ?: { key -> key }) }

    // ───────── 应用信息与设置 ─────────

    /** 对应桥方法 `app.info` */
    fun appInfo(): AppInfoDto = settingsService.appInfo()

    /** 对应桥方法 `settings.get`；未设置过返回 null */
    fun getSetting(key: String): String? = settingsService.getSetting(key)

    /** 对应桥方法 `settings.set` */
    fun setSetting(key: String, value: String) = settingsService.setSetting(key, value)

    // ───────── 面板页签与卡片 ─────────

    /** 对应桥方法 `panel.list` */
    suspend fun panelList(): PanelListDto = panelService.panelList()

    /** 对应桥方法 `panel.tab.create`；名字不合法返回 null */
    suspend fun createTab(name: String): String? = panelService.createTab(name)

    /** 对应桥方法 `panel.tab.rename` */
    suspend fun renameTab(tabId: String, name: String): Boolean =
        panelService.renameTab(tabId, name)

    /** 对应桥方法 `panel.tab.delete`；内置页签拒绝删除 */
    suspend fun deleteTab(tabId: String): Boolean = panelService.deleteTab(tabId)

    /** 对应桥方法 `panel.tab.move` */
    suspend fun moveTab(tabId: String, to: Int): Boolean = panelService.moveTab(tabId, to)

    /** 对应桥方法 `panel.tab.enabled` */
    suspend fun setTabEnabled(tabId: String, enabled: Boolean): Boolean =
        panelService.setTabEnabled(tabId, enabled)

    /** 对应桥方法 `panel.overview` */
    suspend fun panelOverview(tabId: String): PanelOverviewDto = panelService.panelOverview(tabId)

    /** 对应桥方法 `panel.metric.sources` */
    suspend fun metricSources(): List<MetricSourceDto> = panelService.metricSources()

    /** 对应桥方法 `panel.card.add` */
    suspend fun addCard(
        tabId: String,
        type: String,
        sourceKey: String? = null,
        metricKey: String? = null,
        configJson: String? = null,
    ): CardAddResultDto = panelService.addCard(tabId, type, sourceKey, metricKey, configJson)

    /** 对应桥方法 `panel.card.delete` */
    suspend fun deleteCard(tabId: String, cardId: String): Boolean =
        panelService.deleteCard(tabId, cardId)

    /** 对应桥方法 `panel.card.enabled` */
    suspend fun setCardEnabled(cardId: String, enabled: Boolean): Boolean =
        panelService.setCardEnabled(cardId, enabled)

    /** 对应桥方法 `panel.card.move` */
    suspend fun moveCard(tabId: String, cardId: String, to: Int): Boolean =
        panelService.moveCard(tabId, cardId, to)

    /** 对应桥方法 `panel.card.moveTab` */
    suspend fun moveCardToTab(cardId: String, fromTabId: String, toTabId: String): Boolean =
        panelService.moveCardToTab(cardId, fromTabId, toTabId)

    /** 对应桥方法 `panel.card.config` */
    suspend fun updateCardConfig(tabId: String, cardId: String, configJson: String): Boolean =
        panelService.updateCardConfig(tabId, cardId, configJson)

    /** 对应桥方法 `panel.card.rebind`（S2）：指标卡换源，保留卡片位置 */
    suspend fun rebindMetricCard(
        tabId: String,
        cardId: String,
        sourceKey: String,
        metricKey: String?,
    ): Boolean = panelService.rebindMetricCard(tabId, cardId, sourceKey, metricKey)

    /** 对应桥方法 `panel.tab.restore`（S2）：页签删空或全隐藏时恢复默认 */
    suspend fun restoreTabs(): Boolean = panelService.restoreTabs()

    /** 对应桥方法 `panel.chart.data` */
    suspend fun chartData(tabId: String): Map<String, ChartCardDataDto> =
        panelService.chartData(tabId)

    /** 对应桥方法 `panel.chart.sources` */
    suspend fun chartSources(): List<ChartSourceDto> = panelService.chartSources()

    // ───────── 插件运行时能力 ─────────

    /** 对应桥方法 `panel.widget.list` */
    suspend fun widgetList(): List<PluginWidgetDto> = pluginRuntimeService.widgetList()

    /** 对应桥方法 `panel.widget.tree` */
    suspend fun widgetTree(pluginId: String, widgetId: String): PluginNode? =
        pluginRuntimeService.widgetTree(pluginId, widgetId)

    /** 对应桥方法 `plugin.header.list` */
    suspend fun pluginHeaderList(pluginIds: List<String>?): PluginHeaderListDto =
        pluginRuntimeService.headerList(pluginIds)

    /** 对应桥方法 `plugin.web.page` */
    suspend fun pluginWebPage(
        pluginId: String,
        instanceId: String = "",
        purpose: String = "view",
        route: String = "",
    ): PluginWebPageDto =
        pluginRuntimeService.pluginWebPage(pluginId, instanceId, purpose, route)

    /** 对应桥方法 `plugin.web.config` */
    suspend fun pluginWebConfig(
        pluginId: String,
        instanceId: String = "",
    ): PluginWebConfigDto =
        pluginRuntimeService.pluginWebConfig(pluginId, instanceId)

    /** 对应桥方法 `http.fetch` */
    suspend fun httpFetch(pluginId: String, request: PluginWebFetchRequest): HttpFetchResultDto =
        pluginRuntimeService.httpFetch(pluginId, request)

    /** 对应桥方法 `plugin.action` */
    suspend fun pluginAction(pluginId: String, actionId: String, value: String?): ActionResultDto =
        pluginRuntimeService.pluginAction(pluginId, actionId, value)

    /** 对应桥方法 `plugin.session.submit` */
    suspend fun sessionSubmit(pluginId: String, key: String, text: String): ActionResultDto =
        pluginRuntimeService.sessionSubmit(pluginId, key, text)

    // ───────── 任务编辑（M5b-C）：全部委托给 TaskEditService ─────────

    /**
     * 对应桥方法 `panel.task.get`。
     *
     * `taskId = 0` 返回新建默认值；任务不存在返回 null，由桥层转成参数错误。
     * 面板后端未装配时同样给默认值，让编辑页在纯前端环境也能渲染。
     */
    suspend fun taskGet(taskId: Long): TaskDto? {
        val service = taskService() ?: return TaskEditService.defaultDto()
        return service.load(taskId)
    }

    /** 对应桥方法 `panel.task.save`。失败原因见 [TaskSaveResultDto.message] */
    suspend fun taskSave(task: TaskDto): TaskSaveResultDto =
        taskService()?.save(task) ?: TaskSaveResultDto(false, null, "面板后端未装配")

    /** 对应桥方法 `panel.task.delete` */
    suspend fun taskDelete(taskId: Long): Boolean = taskService()?.delete(taskId) ?: false

    /** 对应桥方法 `panel.task.enabled` */
    suspend fun taskSetEnabled(taskId: Long, enabled: Boolean): Boolean =
        taskService()?.setEnabled(taskId, enabled) ?: false

    /** 对应桥方法 `panel.task.markDone` */
    suspend fun taskMarkDone(taskId: Long): TaskMarkResultDto =
        taskService()?.markDone(taskId) ?: TaskMarkResultDto(false, "面板后端未装配")

    /** 对应桥方法 `panel.task.reevaluate` */
    suspend fun taskReevaluate(): TaskReevaluateResultDto =
        TaskReevaluateResultDto(taskService()?.reevaluate() ?: 0)

    /** 对应桥方法 `panel.task.sources` */
    suspend fun taskSources(): List<TaskSourceDto> = taskService()?.sources() ?: emptyList()

    /** 对应桥方法 `panel.rule.list` */
    suspend fun ruleGroups(): List<RuleGroupDto> = taskService()?.ruleGroups() ?: emptyList()

    // ───────── 插件列表与详情（M5c） ─────────

    /**
     * 对应桥方法 `plugin.list`。
     *
     * 与插件页使用同一次扫描结果：先 `refresh` 拿已装列表，再补待信任与加载失败。
     * `ready` 恒为 true——这里返回的是完成一次扫描后的快照，前端不必再区分加载态。
     */
    suspend fun pluginList(): PluginList {
        val installed = pluginHost.refresh()
        return PluginList(
            installed = installed,
            pending = pluginHost.pending(),
            broken = pluginHost.broken(),
            ready = true,
        )
    }

    /** 对应桥方法 `plugin.page` */
    suspend fun pluginPage(): PluginPageDto = pluginPageService.page()

    /** 对应桥方法 `plugin.install` */
    suspend fun pluginInstall(): PluginInstallResultDto = pluginPageService.install()

    /** 对应桥方法 `plugin.overwrite` */
    suspend fun pluginOverwrite(confirm: Boolean): Boolean =
        pluginPageService.resolveOverwrite(confirm)

    /** 对应桥方法 `plugin.trust` */
    suspend fun pluginTrust(archiveName: String): Boolean =
        pluginPageService.trust(archiveName)

    /** 对应桥方法 `plugin.deletePending` */
    suspend fun pluginDeletePending(archiveName: String): Boolean =
        pluginPageService.deletePending(archiveName)

    /** 对应桥方法 `plugin.enabled` */
    suspend fun pluginSetEnabled(pluginId: String, enabled: Boolean): Boolean =
        pluginPageService.setEnabled(pluginId, enabled)

    /** 对应桥方法 `plugin.uninstall` */
    suspend fun pluginUninstall(pluginId: String, clearData: Boolean): Boolean =
        pluginPageService.uninstall(pluginId, clearData)

    /** 对应桥方法 `plugin.clearData` */
    suspend fun pluginClearData(pluginId: String): Boolean =
        pluginPageService.clearData(pluginId)

    /** 对应桥方法 `plugin.sync` */
    suspend fun pluginSync(pluginId: String): ActionResultDto =
        pluginPageService.sync(pluginId)

    /** 对应桥方法 `plugin.auth` */
    suspend fun pluginAuth(
        pluginId: String,
        intent: String,
        values: Map<String, String>,
    ): LoginUiDto = pluginPageService.auth(pluginId, intent, values)

    /** 对应桥方法 `plugin.detail`（M5c-2） */
    suspend fun pluginDetail(pluginId: String): PluginDetailDto =
        pluginPageService.detail(pluginId)

    /** 对应桥方法 `plugin.detail.raw`（M5c-2） */
    suspend fun pluginDetailRaw(pluginId: String, from: String?, to: String): PluginRawDto =
        pluginPageService.raw(pluginId, from, to)

    // ───────── 设置页子页（M5d）：全部委托给 SettingsExtraService ─────────

    /** 对应桥方法 `settings.collection` */
    fun collectionSettings(): CollectionSettingsDto = settingsExtraService.collectionSettings()

    /** 对应桥方法 `settings.collection.set` */
    suspend fun setCollectionInterval(interval: String): Boolean =
        settingsExtraService.setCollectionInterval(interval)

    /** 对应桥方法 `settings.capture` */
    fun captureSettings(): CaptureSettingsDto = settingsExtraService.captureSettings()

    /** 对应桥方法 `settings.capture.set` */
    suspend fun setPauseOnScreenOff(value: Boolean): Boolean =
        settingsExtraService.setPauseOnScreenOff(value)

    /** 对应桥方法 `app.icon` */
    suspend fun appIconDataUri(): String? = settingsExtraService.appIconDataUri()

    // ───────── 原生能力桥（M9） ─────────

    /** 对应桥方法 `app.native.status`；未装配时 `available=false` */
    fun nativeStatus(): NativeStatusDto = settingsService.nativeStatus()

    /** 对应桥方法 `app.native.open`；未装配或不认识该键返回 false */
    fun openNativeSetting(key: String): Boolean = settingsService.openNativeSetting(key)

    /** 对应桥方法 `panel.sourceHealth.open`；`actionKey` 原样转交给探测器 */
    fun openSourceHealthSettings(actionKey: String): Boolean =
        settingsService.openSourceHealthSettings(actionKey)

    // ───────── 运行日志（M5d） ─────────

    /** 对应桥方法 `log.page` */
    suspend fun logPage(level: String?, query: String?, limit: Int, offset: Int): LogPageDto =
        logService.page(level, query, limit, offset)

    /** 对应桥方法 `log.export` */
    suspend fun logExport(level: String?, query: String?): ActionResultDto =
        logService.export(level, query)

    /** 对应桥方法 `log.clear` */
    suspend fun logClear(): ActionResultDto = logService.clear()

    // ───────── 后台任务（S1） ─────────

    /** 对应桥方法 `app.tasks`：进行中与最近完成的任务快照 */
    fun backgroundTasks(): BackgroundTasksDto = taskService.snapshot()

    // ───────── 规则页（S3） ─────────

    /** 对应桥方法 `rules.page` */
    suspend fun rulesPage(): RulesPageDto = rulesService.page()

    /** 对应桥方法 `rules.apps` */
    suspend fun ruleApps(): List<RuleAppDto> = rulesService.apps()

    /** 对应桥方法 `rules.toggle` */
    suspend fun ruleSetEnabled(id: Long, enabled: Boolean): Boolean =
        rulesService.setEnabled(id, enabled)

    /** 对应桥方法 `rules.delete` */
    suspend fun ruleDelete(id: Long): Boolean = rulesService.delete(id)

    /** 对应桥方法 `rules.clearToday` */
    suspend fun ruleClearToday(): Boolean = rulesService.clearToday()

    /** 对应桥方法 `rules.permissions.refresh` */
    suspend fun rulePermissions(): RulePermissionsDto = rulesService.permissions()

    /** 对应桥方法 `rules.edit` */
    suspend fun ruleEdit(ruleId: Long, packageName: String = ""): RuleEditDto =
        rulesService.edit(ruleId, packageName)

    /** 对应桥方法 `rules.save` */
    suspend fun ruleSave(request: RuleSaveRequestDto): RuleSaveResultDto =
        rulesService.save(request)

    /** 对应桥方法 `rules.source.create` */
    suspend fun ruleCreateSource(name: String, bucket: String): RuleSourceCreateResultDto =
        rulesService.createSource(name, bucket)

    // ───────── 趋势页（S4） ─────────

    /** 对应桥方法 `trend.page`；range 取 `WEEK` / `MONTH` */
    suspend fun trendPage(range: String): TrendPageDto = trendService.page(range)

    // ───────── 指标页与提醒页（S5） ─────────

    /** 对应桥方法 `metrics.page` */
    suspend fun metricsPage(): MetricsPageDto = metricsService.page()

    /** 对应桥方法 `metrics.create` */
    suspend fun metricsCreate(name: String, bucket: String): Boolean =
        metricsService.create(name, bucket)

    /** 对应桥方法 `remind.status` */
    suspend fun remindStatus(): RemindStatusDto = remindService.status()

    /** 对应桥方法 `remind.test` */
    suspend fun remindTest(action: String, level: String?, taskId: Long?): RemindActionResultDto =
        remindService.test(action, level, taskId)

    // ───────── 通知源调试与 IPC 自检（1.2） ─────────

    /** 对应桥方法 `notice.debug.page` */
    suspend fun noticeDebugPage(limit: Int): NoticeDebugPageDto = diagnosticsService.noticePage(limit)

    /** 对应桥方法 `notice.raw.clear` */
    suspend fun noticeClearRaws(): Boolean = diagnosticsService.noticeClearRaws()

    /** 对应桥方法 `notice.match.test` */
    suspend fun noticeMatchTest(packageName: String, content: String): NoticeMatchResultDto =
        diagnosticsService.noticeTestMatch(packageName, content)

    /** 对应桥方法 `app.ipc.debug`：`action` 取 `status` / `write` / `queue` */
    suspend fun ipcDebug(action: String): IpcDebugDto = diagnosticsService.ipcDebug(action)
}
