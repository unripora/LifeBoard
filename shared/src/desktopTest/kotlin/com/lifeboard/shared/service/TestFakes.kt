package com.lifeboard.shared.service

import com.lifeboard.plugin.api.ActionResult
import com.lifeboard.plugin.api.PluginNode
import com.lifeboard.shared.platform.AppInfo
import com.lifeboard.shared.platform.PickedFile
import com.lifeboard.shared.platform.PluginHost
import com.lifeboard.shared.platform.PluginInstallResult
import com.lifeboard.shared.platform.PluginList
import com.lifeboard.shared.platform.PluginSummary
import com.lifeboard.shared.platform.PluginWidgetEntry
import com.lifeboard.shared.platform.PluginWidgetsBackend
import com.lifeboard.shared.repository.DashboardStore
import com.lifeboard.shared.repository.model.DashboardCard
import com.lifeboard.shared.repository.model.DashboardTab
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf

/**
 * 测试用的假实现，供服务层与桥接层共用。
 *
 * 读路径给真实的小数据；写路径与「本用例不该走到」的方法一律 `error(...)`，
 * 一旦被调用立刻暴露，而不是悄悄返回默认值让断言变绿。
 */

internal class FakeAppInfo : AppInfo {
    override val packageId = "com.lifeboard.app"
    override val versionName = "1.2.3"
    override val osDescription = "Windows 11 10.0"
    override val deviceDescription = "Desktop"
    override fun nowForExport() = "2026-11-28 09:00:00"
    override val appLabel = "LifeBoard"
    override val buildNumber = 42L
    override val minPlatform = "Windows 10"
    override val targetPlatform = "Windows 11"
    override val updatedAt = "2026-11-28 09:00:00"
}

internal class FakeSettings : com.lifeboard.shared.platform.SettingsStore {
    val map = mutableMapOf<String, String>()
    override fun getString(key: String, default: String) = map[key] ?: default
    override fun getInt(key: String, default: Int) = map[key]?.toIntOrNull() ?: default
    override fun getLong(key: String, default: Long) = map[key]?.toLongOrNull() ?: default
    override fun getBoolean(key: String, default: Boolean) = map[key]?.toBooleanStrictOrNull() ?: default
    override fun putString(key: String, value: String) { map[key] = value }
    override fun putInt(key: String, value: Int) { map[key] = value.toString() }
    override fun putLong(key: String, value: Long) { map[key] = value.toString() }
    override fun putBoolean(key: String, value: Boolean) { map[key] = value.toString() }
    override fun remove(key: String) { map.remove(key) }
    override fun contains(key: String) = map.containsKey(key)
}

/** 读路径与页签/卡片写路径都用内存实现，语义对齐真实 Store 契约 */
internal class FakeDashboardStore : DashboardStore {
    var tabs: List<DashboardTab> = emptyList()
    val cards = mutableMapOf<String, List<DashboardCard>>()

    override fun observeTabs(): Flow<List<DashboardTab>> = flowOf(tabs)
    override suspend fun getTabs(): List<DashboardTab> = tabs
    override suspend fun getTab(tabId: String): DashboardTab? = tabs.firstOrNull { it.tabId == tabId }
    override suspend fun countTabs(): Int = tabs.size
    override suspend fun ensureInitialized(
        tabs: List<DashboardTab>,
        cards: List<DashboardCard>,
    ): List<DashboardTab> = error("unused")

    override suspend fun saveTab(tab: DashboardTab) {
        tabs = (tabs.filterNot { it.tabId == tab.tabId } + tab).sortedBy { it.order }
    }

    override suspend fun saveTabs(tabs: List<DashboardTab>) {
        this.tabs = tabs.sortedBy { it.order }
    }

    override suspend fun deleteTab(tabId: String) {
        tabs = tabs.filterNot { it.tabId == tabId }
        cards.remove(tabId)
    }

    override suspend fun renameTab(tabId: String, name: String) {
        tabs = tabs.map { if (it.tabId == tabId) it.copy(name = name) else it }
    }

    override suspend fun setTabOrder(tabId: String, order: Int) {
        tabs = tabs.map { if (it.tabId == tabId) it.copy(order = order) else it }
    }

    override suspend fun setTabEnabled(tabId: String, enabled: Boolean) {
        tabs = tabs.map { if (it.tabId == tabId) it.copy(enabled = enabled) else it }
    }
    override fun observeCardsByTab(tabId: String): Flow<List<DashboardCard>> =
        flowOf(cards[tabId].orEmpty())

    override suspend fun getCardsByTab(tabId: String): List<DashboardCard> =
        cards[tabId].orEmpty().sortedBy { it.order }

    override suspend fun countCards(): Int = cards.values.sumOf { it.size }

    /** upsert：主键存在则覆盖，跨页签时把旧页签里的同一行摘掉（对齐真实表的主键语义） */
    override suspend fun saveCard(card: DashboardCard) {
        cards.keys.toList().forEach { key ->
            cards[key] = cards.getValue(key).filterNot { it.cardId == card.cardId }
        }
        cards[card.tabId] = (cards[card.tabId].orEmpty() + card).sortedBy { it.order }
    }

    override suspend fun saveCards(cards: List<DashboardCard>) {
        cards.forEach { saveCard(it) }
    }

    /** 主键重复或被 (tabId, type) 唯一索引挡住时返回 -1，与真实 Store 契约一致 */
    override suspend fun insertCard(card: DashboardCard): Long {
        if (cards.values.any { list -> list.any { it.cardId == card.cardId } }) return -1
        val repeatable = card.type == "METRIC" || card.type == "CHART" || card.type == "PLUGIN_WIDGET"
        if (!repeatable && cards[card.tabId].orEmpty().any { it.type == card.type }) return -1
        cards[card.tabId] = (cards[card.tabId].orEmpty() + card).sortedBy { it.order }
        return 0
    }

    override suspend fun deleteCard(cardId: String) {
        cards.keys.toList().forEach { key ->
            cards[key] = cards.getValue(key).filterNot { it.cardId == cardId }
        }
    }

    override suspend fun deleteCardsByTab(tabId: String): Int {
        val count = cards[tabId].orEmpty().size
        cards[tabId] = emptyList()
        return count
    }

    override suspend fun setCardOrder(cardId: String, order: Int) {
        cards.keys.toList().forEach { key ->
            cards[key] = cards.getValue(key)
                .map { if (it.cardId == cardId) it.copy(order = order) else it }
                .sortedBy { it.order }
        }
    }

    override suspend fun setCardEnabled(cardId: String, enabled: Boolean) {
        cards.keys.toList().forEach { key ->
            cards[key] = cards.getValue(key)
                .map { if (it.cardId == cardId) it.copy(enabled = enabled) else it }
        }
    }

    override suspend fun moveCardToTab(cardId: String, tabId: String) {
        val card = cards.values.flatten().firstOrNull { it.cardId == cardId } ?: return
        val order = (cards[tabId].orEmpty().maxOfOrNull { it.order } ?: -1) + 1
        saveCard(card.copy(tabId = tabId, order = order))
    }
}

/**
 * 任务 / 指标 / 规则的内存实现，供 M5b-C 的任务服务与桥接测试用。
 *
 * 只把用例真正走到的读写实现成内存语义，其余方法 `error("unused")`，
 * 一旦调用路径超出预期会立刻暴露。
 */
internal class FakeTaskStore(
    initial: List<com.lifeboard.core.model.TaskConfig> = emptyList(),
) : com.lifeboard.shared.repository.TaskStore {
    val tasks = initial.associateBy { it.id }.toMutableMap()
    val records = mutableMapOf<Pair<Long, String>, com.lifeboard.core.model.DailyRecord>()
    val streaks = mutableMapOf<Long, com.lifeboard.core.model.StreakInfo>()
    private var seq = initial.maxOfOrNull { it.id } ?: 0L

    override fun observeAll(): Flow<List<com.lifeboard.core.model.TaskConfig>> =
        flowOf(tasks.values.sortedBy { it.id })

    override suspend fun getAll(): List<com.lifeboard.core.model.TaskConfig> =
        tasks.values.sortedBy { it.id }

    override suspend fun getEnabled(): List<com.lifeboard.core.model.TaskConfig> =
        tasks.values.filter { it.enabled }.sortedBy { it.id }

    override suspend fun getById(id: Long): com.lifeboard.core.model.TaskConfig? = tasks[id]

    override suspend fun countByRule(ruleId: Long): Int = tasks.values.count { it.ruleId == ruleId }

    override suspend fun save(task: com.lifeboard.core.model.TaskConfig): Long {
        val id = if (task.id == 0L) ++seq else task.id
        tasks[id] = task.copy(id = id)
        return id
    }

    override suspend fun deleteById(id: Long) {
        tasks.remove(id)
        records.keys.removeAll { it.first == id }
        streaks.remove(id)
    }

    override fun observeRecordsByDate(date: String): Flow<List<com.lifeboard.core.model.DailyRecord>> =
        flowOf(records.filterKeys { it.second == date }.values.toList())

    override suspend fun getRecordsByDate(date: String): List<com.lifeboard.core.model.DailyRecord> =
        records.filterKeys { it.second == date }.values.toList()

    override suspend fun getRecord(
        taskId: Long,
        date: String,
    ): com.lifeboard.core.model.DailyRecord? = records[taskId to date]

    override suspend fun getRecordsInRange(
        from: String,
        to: String,
    ): List<com.lifeboard.core.model.DailyRecord> =
        records.values.filter { it.date in from..to }.sortedBy { it.date }

    override suspend fun countRecordsByOrigin(
        from: String,
        to: String,
    ): Map<String, Map<String, Int>> = error("unused")

    override suspend fun saveRecord(record: com.lifeboard.core.model.DailyRecord) {
        records[record.taskId to record.date] = record
    }

    override suspend fun saveManualRecord(record: com.lifeboard.core.model.DailyRecord) {
        records[record.taskId to record.date] = record
    }

    override suspend fun getStreak(taskId: Long): com.lifeboard.core.model.StreakInfo? = streaks[taskId]

    override fun observeAllStreaks(): Flow<List<com.lifeboard.core.model.StreakInfo>> =
        flowOf(streaks.values.toList())

    override suspend fun getAllStreaks(): List<com.lifeboard.core.model.StreakInfo> =
        streaks.values.toList()

    override suspend fun saveStreak(streak: com.lifeboard.core.model.StreakInfo) {
        streaks[streak.taskId] = streak
    }
}

/** 指标读取用内存表；其余投影方法用例不涉及 */
internal class FakeMetricStore(
    initial: List<com.lifeboard.core.model.MetricRecord> = emptyList(),
) : com.lifeboard.shared.repository.MetricStore {
    val metrics = initial.toMutableList()

    override suspend fun getMetric(
        sourceKey: String,
        date: String,
        bucket: String,
        instanceId: String,
    ): com.lifeboard.core.model.MetricRecord? = metrics.firstOrNull {
        it.source.key == sourceKey && it.date == date &&
            it.bucket.name == bucket && it.instanceId == instanceId
    }

    override suspend fun getMetricsByDate(date: String): List<com.lifeboard.core.model.MetricRecord> =
        metrics.filter { it.date == date }

    override suspend fun getMetricsInRange(
        from: String,
        to: String,
    ): List<com.lifeboard.core.model.MetricRecord> = metrics.filter { it.date in from..to }

    override suspend fun getSourceRange(
        sourceKey: String,
        bucket: String,
        from: String,
        to: String,
        instanceId: String,
    ): List<com.lifeboard.core.model.MetricRecord> = metrics.filter {
        it.source.key == sourceKey && it.bucket.name == bucket &&
            it.date in from..to && it.instanceId == instanceId
    }

    override suspend fun latestDateWithBucket(
        sourceKey: String,
        bucket: String,
        from: String,
        today: String,
        instanceId: String,
    ): String? = error("unused")

    override suspend fun saveMetric(metric: com.lifeboard.core.model.MetricRecord) {
        metrics.add(metric)
    }

    override suspend fun incrementMetric(
        sourceKey: String,
        date: String,
        bucket: String,
        delta: Double,
        instanceId: String,
    ) = error("unused")

    override suspend fun deleteMetricsBySource(sourceKey: String, instanceId: String): Int =
        error("unused")

    override suspend fun deleteMetricsByPlugin(pluginId: String): Int = error("unused")

    override suspend fun deleteMetricsByPluginInstance(pluginId: String, instanceId: String): Int =
        error("unused")

    override suspend fun getMetricMeta(sourceType: String): com.lifeboard.shared.repository.model.MetricMeta? =
        error("unused")

    override suspend fun getMetricMetas(
        sourceTypes: Collection<String>,
    ): Map<String, com.lifeboard.shared.repository.model.MetricMeta> = error("unused")

    override suspend fun saveMetricMeta(meta: com.lifeboard.shared.repository.model.MetricMeta) =
        error("unused")

    override suspend fun deleteMetricMetaByPlugin(pluginId: String): Int = error("unused")

    override fun observeSourceHealth(): Flow<List<com.lifeboard.core.model.SourceHealth>> = flowOf(emptyList())

    override suspend fun getAllSourceHealth(): List<com.lifeboard.core.model.SourceHealth> = emptyList()

    override suspend fun saveSourceHealth(health: com.lifeboard.core.model.SourceHealth) = error("unused")

    override suspend fun deleteSourceHealthByPlugin(pluginId: String): Int = error("unused")

    override suspend fun deleteSourceHealthByPluginInstance(pluginId: String, instanceId: String): Int =
        error("unused")

    override suspend fun deleteSourceHealth(sourceKey: String, instanceId: String): Int =
        error("unused")

    override fun observeAppUsageByDate(
        date: String,
    ): Flow<List<com.lifeboard.shared.repository.model.AppUsageRecord>> = error("unused")

    override suspend fun getAppUsageByDate(
        date: String,
    ): List<com.lifeboard.shared.repository.model.AppUsageRecord> = error("unused")

    override suspend fun saveAppUsage(rows: List<com.lifeboard.shared.repository.model.AppUsageRecord>) =
        error("unused")

    override suspend fun deleteAppUsageByDate(date: String) = error("unused")

    override suspend fun trimAppUsageBefore(keepFrom: String) = error("unused")

    override suspend fun sumAppUsageInRange(
        from: String,
        to: String,
    ): List<com.lifeboard.shared.repository.model.AppUsageSum> = error("unused")
}

/** 规则读取用给定列表；其余方法用例不涉及 */
internal class FakeRuleStore(
    private val rules: List<com.lifeboard.shared.repository.model.CaptureRuleRecord> = emptyList(),
) : com.lifeboard.shared.repository.RuleStore {
    override fun observeRules(): Flow<List<com.lifeboard.shared.repository.model.CaptureRuleRecord>> =
        flowOf(rules)

    override suspend fun getEnabledRules(): List<com.lifeboard.shared.repository.model.CaptureRuleRecord> =
        rules.filter { it.enabled }

    override suspend fun getEnabledRulesByPackage(
        packageName: String,
    ): List<com.lifeboard.shared.repository.model.CaptureRuleRecord> = error("unused")

    override suspend fun getAllRules(): List<com.lifeboard.shared.repository.model.CaptureRuleRecord> = rules

    override suspend fun getRule(id: Long): com.lifeboard.shared.repository.model.CaptureRuleRecord? =
        rules.firstOrNull { it.id == id }

    override suspend fun saveRule(rule: com.lifeboard.shared.repository.model.CaptureRuleRecord): Long =
        error("unused")

    override suspend fun deleteRule(id: Long) = error("unused")

    override suspend fun countRulesBySource(sourceName: String): Int = error("unused")

    override fun observeCustomSources(): Flow<List<com.lifeboard.shared.repository.model.CustomSourceRecord>> =
        flowOf(emptyList())

    override suspend fun getCustomSources(): List<com.lifeboard.shared.repository.model.CustomSourceRecord> =
        emptyList()

    override suspend fun getCustomSource(
        id: Long,
    ): com.lifeboard.shared.repository.model.CustomSourceRecord? = error("unused")

    override suspend fun saveCustomSource(
        source: com.lifeboard.shared.repository.model.CustomSourceRecord,
    ): Long = error("unused")

    override suspend fun deleteCustomSource(id: Long) = error("unused")

    override suspend fun insertRawNotification(
        entry: com.lifeboard.shared.repository.model.RawNotificationRecord,
    ) = error("unused")

    override fun observeRecentRawNotifications(
        limit: Int,
    ): Flow<List<com.lifeboard.shared.repository.model.RawNotificationRecord>> = error("unused")

    override suspend fun trimRawNotifications(keep: Int) = error("unused")

    override suspend fun clearRawNotifications() = error("unused")
}

/** 面板业务端口的内存实现：任务服务只用到仓储与自建源 */
internal class FakePanelScope(
    override val taskStore: FakeTaskStore = FakeTaskStore(),
    override val metricStore: FakeMetricStore = FakeMetricStore(),
    override val ruleStore: FakeRuleStore = FakeRuleStore(),
    private val customs: List<com.lifeboard.plugin.api.SourceRef.Custom> = emptyList(),
) : com.lifeboard.shared.panel.PanelScope {
    var savedTaskIds = mutableListOf<Long>()
    var deletedTaskIds = mutableListOf<Long>()

    override suspend fun customSources(): List<com.lifeboard.plugin.api.SourceRef.Custom> = customs

    override suspend fun pluginMetrics(): Map<String, com.lifeboard.shared.panel.PluginMetricSet> = emptyMap()

    override suspend fun onTaskSaved(taskId: Long) {
        savedTaskIds.add(taskId)
    }

    override suspend fun onTaskDeleted(taskId: Long) {
        deletedTaskIds.add(taskId)
    }
}

/** 只实现列表读取；安装/信任等写路径用 error 标记 */
internal class FakePluginHost(
    private val installed: List<PluginSummary> = emptyList(),
    private val pendingRows: List<com.lifeboard.shared.platform.PendingPlugin> = emptyList(),
    private val brokenRows: List<com.lifeboard.shared.platform.PendingPlugin> = emptyList(),
    private val engine: Boolean = true,
) : PluginHost {
    /** 记录信任调用：包名 + 指纹集合（用于断言前端无法替换指纹） */
    val trusted = mutableListOf<Pair<String, Set<String>>>()
    val revoked = mutableListOf<String>()
    val uninstalled = mutableListOf<Pair<String, Boolean>>()
    val clearedData = mutableListOf<String>()
    val deletedPending = mutableListOf<String>()
    var installOutcome: PluginInstallResult = PluginInstallResult.Failed("unused")
    var overwriteResult = true
    var overwritePackage: String? = null
    var discardCalls = 0

    override fun engineAvailable(): Boolean = engine
    override fun snapshots(): Flow<PluginList> = flowOf(PluginList(installed = installed, ready = true))
    override suspend fun refresh(): List<PluginSummary> = installed
    override suspend fun pending(): List<com.lifeboard.shared.platform.PendingPlugin> = pendingRows
    override suspend fun broken(): List<com.lifeboard.shared.platform.PendingPlugin> = brokenRows
    override suspend fun install(file: PickedFile): PluginInstallResult = installOutcome
    override suspend fun confirmOverwrite(packageName: String): Boolean {
        overwritePackage = packageName
        return overwriteResult
    }

    override suspend fun discardStaged() {
        discardCalls++
    }

    override suspend fun trust(packageName: String, signatureHashes: Set<String>) {
        trusted += packageName to signatureHashes
    }

    override suspend fun revokeTrust(pluginId: String) {
        revoked += pluginId
    }

    override suspend fun uninstall(pluginId: String, clearData: Boolean) {
        uninstalled += pluginId to clearData
    }

    override suspend fun clearPluginData(pluginId: String) {
        clearedData += pluginId
    }

    override suspend fun uninstallPending(archiveName: String) {
        deletedPending += archiveName
    }

    override suspend fun clearCredentials(pluginId: String): Int = 0
}

/** 插件业务调用假件（M5c）：登录/健康度/详情/同步都按给定值返回 */
internal class FakePluginInvoker(
    private val healthState: com.lifeboard.plugin.api.PluginHealth =
        com.lifeboard.plugin.api.PluginHealth.Healthy,
    private val auth: com.lifeboard.plugin.api.AuthState? = null,
    private val detailRoot: PluginNode? = null,
    private val loginResult: com.lifeboard.plugin.api.LoginResult =
        com.lifeboard.plugin.api.LoginResult.Failure("unused"),
    private val collectOutcome: com.lifeboard.shared.platform.CollectOutcome =
        com.lifeboard.shared.platform.CollectOutcome.NoData,
) : com.lifeboard.shared.platform.PluginInvoker {
    val logins = mutableListOf<Pair<Map<String, String>, com.lifeboard.plugin.api.LoginOptions?>>()
    val logouts = mutableListOf<String>()
    val collected = mutableListOf<String>()

    override suspend fun login(
        pluginId: String,
        inputs: Map<String, String>,
        options: com.lifeboard.plugin.api.LoginOptions?,
        instanceId: String,
    ): com.lifeboard.plugin.api.LoginResult {
        logins += inputs to options
        return loginResult
    }

    override suspend fun logout(pluginId: String, instanceId: String) {
        logouts += pluginId
    }

    override suspend fun authState(
        pluginId: String,
        instanceId: String,
    ): com.lifeboard.plugin.api.AuthState? = auth

    override suspend fun detailUi(pluginId: String, instanceId: String): PluginNode? = detailRoot

    override suspend fun onAction(
        pluginId: String,
        actionId: String,
        value: String?,
        instanceId: String,
    ): ActionResult = ActionResult.NoOp

    override suspend fun health(
        pluginId: String,
        instanceId: String,
    ): com.lifeboard.plugin.api.PluginHealth = healthState

    override suspend fun metricSeries(
        pluginId: String,
        days: Int,
        instanceId: String,
    ): List<com.lifeboard.plugin.api.MetricSeries> = emptyList()

    override suspend fun collectNow(
        pluginId: String,
        instanceId: String,
    ): com.lifeboard.shared.platform.CollectOutcome {
        collected += pluginId
        return collectOutcome
    }
}

/** 详情页原始条目假件：返回固定一页并记录查询区间 */
internal class FakePluginDetailStore(
    private val page: com.lifeboard.shared.platform.PluginRawPage =
        com.lifeboard.shared.platform.PluginRawPage(),
) : com.lifeboard.shared.platform.PluginDetailStore {
    var lastQuery: Triple<String, String?, String>? = null

    override suspend fun rawRecords(
        pluginId: String,
        from: String?,
        to: String,
        instanceId: String,
    ): com.lifeboard.shared.platform.PluginRawPage {
        lastQuery = Triple(pluginId, from, to)
        return page
    }
}

/** 文件选择假件：默认返回一个文件；传 null 模拟用户取消 */
internal class FakeFilePicker(
    private val file: PickedFile? = PickedFile("file:///tmp/demo.jsplugin", "demo.jsplugin"),
) : com.lifeboard.shared.platform.FilePicker {
    var picks = 0

    override suspend fun pickFile(mimeTypes: List<String>): PickedFile? {
        picks++
        return file
    }
}

/**
 * 插件卡片后端的内存实现（M5b-E）。
 *
 * [actionHandler] 决定动作结果，默认回「不需要重绘」；返回 null 表示找不到 widget。
 */
internal class FakeWidgetsBackend(
    private val entries: List<PluginWidgetEntry> = emptyList(),
    private val trees: Map<String, PluginNode?> = emptyMap(),
    private val actionHandler: (String) -> ActionResult = { ActionResult.NoOp },
) : PluginWidgetsBackend {
    val actions = mutableListOf<String>()

    override suspend fun listWidgets(): List<PluginWidgetEntry> = entries

    override suspend fun tree(
        pluginId: String,
        widgetId: String,
        instanceId: String,
    ): PluginNode? = trees["$pluginId/$widgetId"]

    override suspend fun action(
        pluginId: String,
        actionId: String,
        value: String?,
        instanceId: String,
    ): ActionResult {
        actions += actionId
        return actionHandler(actionId)
    }
}

/** 自动刷新周期的内存实现（M5d）：记录写入，供断言「存」与「重排」是同一次动作 */
internal class FakeCollection(
    var interval: com.lifeboard.shared.platform.RefreshInterval =
        com.lifeboard.shared.platform.RefreshInterval.DAILY,
    override val supportsAutoRefresh: Boolean = true,
) : com.lifeboard.shared.platform.CollectionBackend {
    val writes = mutableListOf<com.lifeboard.shared.platform.RefreshInterval>()

    override fun currentInterval(): com.lifeboard.shared.platform.RefreshInterval = interval

    override suspend fun setInterval(interval: com.lifeboard.shared.platform.RefreshInterval) {
        this.interval = interval
        writes += interval
    }
}

/** 读屏偏好的内存实现（M5d） */
internal class FakeCapture(
    override val available: Boolean = true,
    var pause: Boolean = true,
) : com.lifeboard.shared.platform.CaptureBackend {
    val writes = mutableListOf<Boolean>()

    override fun isPauseOnScreenOff(): Boolean = pause

    override suspend fun setPauseOnScreenOff(value: Boolean) {
        pause = value
        writes += value
    }
}

/** 应用图标假件（M5d）：返回给定 PNG 字节，记录调用次数 */
internal class FakeAppIcon(
    private val png: ByteArray? = byteArrayOf(1, 2, 3),
) : com.lifeboard.shared.platform.AppIconProvider {
    var calls = 0

    override suspend fun appIconPng(): ByteArray? {
        calls++
        return png
    }
}

/**
 * 运行日志的内存实现（M5d）。
 *
 * 按 `time` 倒序返回，级别与关键字过滤口径与真实 Store 一致；
 * 通知日志相关方法用例不涉及，统一 `error("unused")`。
 */
internal class FakeLogStore(
    initial: List<com.lifeboard.shared.repository.model.AppLogRecord> = emptyList(),
) : com.lifeboard.shared.repository.LogStore {
    val records = initial.toMutableList()
    var snapshotClears = 0

    override suspend fun insertAppLog(log: com.lifeboard.shared.repository.model.AppLogRecord) {
        records += log
    }

    override suspend fun pageAppLogs(
        level: String,
        query: String,
        limit: Int,
        offset: Int,
    ): List<com.lifeboard.shared.repository.model.AppLogRecord> {
        val filtered = records
            .filter { level.isBlank() || it.level == level }
            .filter { query.isBlank() || it.message.contains(query) || it.tag.contains(query) }
            .sortedByDescending { it.time }
        return filtered.drop(offset).take(limit)
    }

    override suspend fun latestAppLogs(limit: Int): List<com.lifeboard.shared.repository.model.AppLogRecord> =
        records.sortedByDescending { it.time }.take(limit)

    override suspend fun countAppLogs(): Int = records.size

    override suspend fun clearAppLogs() {
        records.clear()
    }

    override suspend fun clearPluginSnapshots() {
        snapshotClears++
    }

    override suspend fun trimAppLogs(keepLimit: Int) = Unit

    override suspend fun insertNotificationLog(
        log: com.lifeboard.shared.repository.model.NotificationLogRecord,
    ): Long = error("unused")

    override suspend fun recentNotificationLogs(
        limit: Int,
    ): List<com.lifeboard.shared.repository.model.NotificationLogRecord> = emptyList()
}

/** 日志导出假件（M5d）：记录导出参数，按 [ok] 返回 */
internal class FakeTextExporter(
    override val available: Boolean = true,
    private val ok: Boolean = true,
) : com.lifeboard.shared.platform.TextFileExporter {
    var lastFileName: String? = null
    var lastContent: String? = null

    override suspend fun export(fileName: String, mimeType: String, content: String): Boolean {
        lastFileName = fileName
        lastContent = content
        return ok
    }
}
