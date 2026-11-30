package com.lifeboard.shared.service

import com.lifeboard.core.util.Dates
import com.lifeboard.shared.dashboard.BuiltinTabs
import com.lifeboard.shared.dashboard.CardType
import com.lifeboard.shared.dashboard.ChartConfigCodec
import com.lifeboard.shared.dashboard.DashboardCards
import com.lifeboard.shared.dashboard.DashboardLayout
import com.lifeboard.shared.dashboard.PluginWidgetCodec
import com.lifeboard.shared.dashboard.validateTabName
import com.lifeboard.shared.panel.ChartCardService
import com.lifeboard.shared.panel.MetricQueryService
import com.lifeboard.shared.panel.PanelOverviewService
import com.lifeboard.shared.panel.PanelScope
import com.lifeboard.shared.panel.candidates
import com.lifeboard.shared.panel.sourceKeyFor
import com.lifeboard.shared.panel.toDto
import com.lifeboard.shared.platform.SourceHealthProbe
import com.lifeboard.shared.repository.DashboardStore
import com.lifeboard.shared.repository.model.DashboardCard
import com.lifeboard.shared.repository.model.DashboardTab
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlin.random.Random

/**
 * 面板业务（从 `ApplicationServices` 拆出，M-pre 技术债偿还）。
 *
 * 覆盖桥协议里 `panel.*` 的页签与卡片部分：列表、增删改、排序、概览、指标、
 * 图表读数。只做「取数与写入」，不含 UI 状态。
 *
 * @param store 页签与卡片的读写
 * @param scope 面板业务层入口；未装配（纯测试环境）时概览/指标/图表返回不可用
 * @param sourceHealth 数据源健康度探测；未装配时断源列表为空
 */
class PanelService(
    private val store: DashboardStore,
    private val scope: PanelScope?,
    private val sourceHealth: SourceHealthProbe?,
) {

    /** 默认页签只落一次；失败不置位，下次 `panelList` 会再试 */
    private val defaultsMutex = Mutex()
    private var defaultsEnsured = false

    /**
     * 对应桥方法 `panel.list`。
     *
     * 一次返回全部页签与「页签 → 卡片」，避免前端为每个页签再发一次请求
     * （页签数量少，一次取完更简单）。卡片按 order 升序。
     */
    suspend fun panelList(): PanelListDto {
        // Web 壳不经过 DashboardViewModel，默认布局必须在这里补一次，
        // 否则全新安装（空库）会得到一个没有任何内置页签的空看板
        ensureDefaults()
        val tabs = store.getTabs()
        val cardsByTab = LinkedHashMap<String, List<PanelCardDto>>(tabs.size)
        for (tab in tabs) {
            cardsByTab[tab.tabId] = store.getCardsByTab(tab.tabId)
                .sortedBy { it.order }
                .map { it.toDto() }
        }
        return PanelListDto(
            tabs = tabs.map { it.toDto() },
            cardsByTab = cardsByTab,
        )
    }

    /**
     * 首次取页签前把默认布局落库。
     *
     * Compose 壳由 `DashboardViewModel.init` 调 `ensureDefaults`，Web 壳没有这一步；
     * 放在 `panelList` 里两端都能覆盖。`ensureInitialized` 只在页签表为空时写入，
     * 所以这里只需保证「进程内最多执行一次」。
     */
    private suspend fun ensureDefaults() {
        if (defaultsEnsured) return
        defaultsMutex.withLock {
            if (defaultsEnsured) return
            runCatching { DashboardLayout.ensureInitialized(store) }
                .onSuccess { defaultsEnsured = true }
        }
    }

    /**
     * 对应桥方法 `panel.tab.create`。
     *
     * 名字规则与 Compose 版共用 [validateTabName]；不合法返回 null，由桥层转成参数错误。
     * id 用时间戳，与 `DashboardViewModel.createTab` 保持一致。
     */
    suspend fun createTab(name: String): String? {
        val trimmed = validateTabName(name) ?: return null
        val id = "user_${System.currentTimeMillis()}"
        val order = (store.getTabs().maxOfOrNull { it.order } ?: -1) + 1
        store.saveTab(
            DashboardTab(tabId = id, name = trimmed, order = order, isBuiltin = false),
        )
        return id
    }

    /** 对应桥方法 `panel.tab.rename`。页签不存在或名字不合法返回 false */
    suspend fun renameTab(tabId: String, name: String): Boolean {
        val trimmed = validateTabName(name) ?: return false
        if (store.getTab(tabId) == null) return false
        store.renameTab(tabId, trimmed)
        return true
    }

    /**
     * 对应桥方法 `panel.tab.delete`。
     *
     * 内置页签拒绝删除：它是某一页的唯一入口，删掉之后 Web 端再也无从打开
     * （Compose 版也只允许隐藏）。用户页签连同卡片由 Store 在事务里清理。
     */
    suspend fun deleteTab(tabId: String): Boolean {
        val tab = store.getTab(tabId) ?: return false
        if (tab.isBuiltin) return false
        store.deleteTab(tabId)
        return true
    }

    /** 对应桥方法 `panel.tab.move`。整表重写 order，避免出现重复或空洞 */
    suspend fun moveTab(tabId: String, to: Int): Boolean {
        val tabs = store.getTabs().toMutableList()
        val from = tabs.indexOfFirst { it.tabId == tabId }
        if (from < 0) return false
        val target = to.coerceIn(0, tabs.lastIndex)
        if (from == target) return true
        tabs.add(target, tabs.removeAt(from))
        store.saveTabs(tabs.mapIndexed { index, tab -> tab.copy(order = index) })
        return true
    }

    /** 对应桥方法 `panel.tab.enabled`。关掉只影响导航显示，不删数据 */
    suspend fun setTabEnabled(tabId: String, enabled: Boolean): Boolean {
        if (store.getTab(tabId) == null) return false
        store.setTabEnabled(tabId, enabled)
        return true
    }

    /**
     * 对应桥方法 `panel.overview`（M5b-A）。
     *
     * 未装配面板后端时返回 `available = false` 的空结构，而不是抛异常：
     * 纯测试环境与浏览器 mock 都不该因为「没有数据库」而让面板整页报错。
     */
    suspend fun panelOverview(tabId: String): PanelOverviewDto {
        val panelScope = scope ?: return PanelOverviewDto(
            date = Dates.todayString(),
            available = false,
            weightedScore = 0.0,
            totalWeight = 0.0,
            completedCount = 0,
            activeCount = 0,
            bestCurrentStreak = 0,
            weekScores = emptyList(),
            brokenSources = emptyList(),
            rows = emptyList(),
            metrics = emptyMap(),
        )
        return PanelOverviewService(panelScope, store, sourceHealth).read(tabId)
    }

    /**
     * 对应桥方法 `panel.metric.sources`（M5b-A）。
     *
     * 每个可选指标都预先算好最终 `sourceKey`：插件源的不同指标对应不同的键，
     * 让前端自己解析 `PLUGIN_{id}:{metric}` 只会在两端各写一份易漂移的规则。
     */
    suspend fun metricSources(): List<MetricSourceDto> {
        val panelScope = scope ?: return emptyList()
        return MetricQueryService(panelScope).candidates(panelScope).map { candidate ->
            MetricSourceDto(
                sourceKey = candidate.sourceKey,
                displayName = candidate.displayName,
                groupName = candidate.groupName,
                metrics = candidate.metrics.map { option ->
                    MetricOptionDto(
                        sourceKey = candidate.sourceKeyFor(option),
                        metricKey = option.metricKey,
                        label = option.label,
                        unit = option.unit,
                    )
                },
            )
        }
    }

    /**
     * 对应桥方法 `panel.card.add`（M5b-B）。
     *
     * 校验口径与 `DashboardViewModel.addCard` 完全一致：只有卡片页签能放卡、
     * 类型必须在 [DashboardCards.OFFERABLE] 内、指标卡必须有数据源、同页签不能重复。
     * 与 Compose 版的差别只在返回值：这里把「为什么没加成」一并带回去，
     * 前端弹窗可以直接展示，不必自己再猜一遍规则。
     *
     * 图表卡与插件卡片的行为随阶段推进：图表卡在 D 阶段接入配置校验与落库，
     * 插件卡片仍先在 E 阶段接入。
     */
    suspend fun addCard(
        tabId: String,
        type: String,
        sourceKey: String? = null,
        metricKey: String? = null,
        configJson: String? = null,
    ): CardAddResultDto {
        if (!DashboardCards.isCardTab(tabId)) {
            return CardAddResultDto(false, "这个页签不能放卡片")
        }
        val cardType = DashboardCards.parseType(type)
            ?: return CardAddResultDto(false, "未知的卡片类型：$type")
        // 插件卡片的身份是 configJson 里的「插件 id + widget id」，
        // 由这里的配置判重代替按类型判重（同一页签可以放不同插件的卡）
        if (cardType == CardType.PLUGIN_WIDGET) {
            return addPluginWidgetCard(tabId, configJson)
        }
        if (cardType !in DashboardCards.OFFERABLE) {
            return CardAddResultDto(false, "这种卡片不能添加到页签")
        }
        if (cardType == CardType.METRIC && sourceKey.isNullOrBlank()) {
            return CardAddResultDto(false, "指标卡需要先选择数据源")
        }
        // 图表卡的身份就是那份配置：解不出来或画不出来都不该入库，
        // 否则打开后只会是一张「配置已损坏」的卡
        if (cardType == CardType.CHART) {
            configJson ?: return CardAddResultDto(false, "图表卡需要先完成配置")
            val config = ChartConfigCodec.decode(configJson)
                ?: return CardAddResultDto(false, "图表配置不完整或已损坏")
            if (!config.isRenderable()) {
                return CardAddResultDto(false, "这张图表的配置还不完整，请检查后再保存")
            }
        }
        val existing = store.getCardsByTab(tabId)
        if (DashboardCards.isDuplicate(cardType, sourceKey, metricKey, existing)) {
            return CardAddResultDto(false, "这个页签里已经有同样的卡片了")
        }
        val card = DashboardCard(
            // 与页签一致用时间戳；拼类型名把「同一毫秒加两张同类卡」的主键冲突压到足够低
            cardId = "card_${System.currentTimeMillis()}_${cardType.name.lowercase()}",
            type = cardType.name,
            // 非指标卡不存绑定：留着会让无关卡片也回答「这张卡绑了什么」
            sourceKey = sourceKey.takeIf { cardType == CardType.METRIC },
            metricKey = metricKey.takeIf { cardType == CardType.METRIC },
            configJson = configJson.takeIf { cardType == CardType.CHART },
            order = (existing.maxOfOrNull { it.order } ?: -1) + 1,
            tabId = tabId,
        )
        // insertCard 成功返回 0、被 IGNORE 挡住返回 -1；外键冲突会直接抛异常
        val rowId = runCatching { store.insertCard(card) }.getOrElse { error ->
            return CardAddResultDto(false, error.message ?: "写入卡片失败")
        }
        return if (rowId >= 0) {
            CardAddResultDto(true, null)
        } else {
            CardAddResultDto(false, "卡片已存在，未能添加")
        }
    }

    /**
     * 插件卡片入库（M5b-E）。
     *
     * 配置必须能解出 pluginId/widgetId 才落库：插件后来被卸载时卡片仍要能显示
     * 「不可用」文案，但一份读不懂的配置连「是哪张卡」都说不出来。
     */
    private suspend fun addPluginWidgetCard(tabId: String, configJson: String?): CardAddResultDto {
        val config = PluginWidgetCodec.decode(configJson)
            ?: return CardAddResultDto(false, "插件卡片缺少插件或卡片标识")
        val existing = store.getCardsByTab(tabId)
        val duplicate = existing.any { row ->
            DashboardCards.parseType(row.type) == CardType.PLUGIN_WIDGET &&
                PluginWidgetCodec.decode(row.configJson)?.let {
                    it.pluginId == config.pluginId && it.widgetId == config.widgetId
                } == true
        }
        if (duplicate) return CardAddResultDto(false, "这个页签里已经有同样的插件卡片了")
        val card = DashboardCard(
            // 同一毫秒连点同一张卡会撞主键；拼随机后缀把概率压到足够低
            cardId = "card_${System.currentTimeMillis()}_widget_${Random.nextInt(1000, 9999)}",
            type = CardType.PLUGIN_WIDGET.name,
            order = (existing.maxOfOrNull { it.order } ?: -1) + 1,
            tabId = tabId,
            configJson = PluginWidgetCodec.encode(config),
        )
        val rowId = runCatching { store.insertCard(card) }.getOrElse { error ->
            return CardAddResultDto(false, error.message ?: "写入卡片失败")
        }
        return if (rowId >= 0) {
            CardAddResultDto(true, null)
        } else {
            CardAddResultDto(false, "卡片已存在，未能添加")
        }
    }

    /**
     * 对应桥方法 `panel.card.delete`（M5b-B）。
     *
     * 删完把该页签的 order 重写成 0..n-1：留着空洞会让「下移」跳过一格，
     * 表现成点了没反应。卡片不存在返回 false，让前端能区分「删过了」与「删失败」。
     */
    suspend fun deleteCard(tabId: String, cardId: String): Boolean {
        val cards = store.getCardsByTab(tabId)
        if (cards.none { it.cardId == cardId }) return false
        store.deleteCard(cardId)
        cards.filterNot { it.cardId == cardId }.forEachIndexed { index, row ->
            if (row.order != index) store.setCardOrder(row.cardId, index)
        }
        return true
    }

    /**
     * 对应桥方法 `panel.card.rebind`（S2）。
     *
     * 换绑保留卡片在页签里的位置与顺序——「删掉再加」会让卡片跳到末尾。
     * 目标绑定与本页签另一张指标卡重复时整条放弃，避免出现两张同数字的卡。
     */
    suspend fun rebindMetricCard(
        tabId: String,
        cardId: String,
        sourceKey: String,
        metricKey: String?,
    ): Boolean {
        if (sourceKey.isBlank()) return false
        val cards = store.getCardsByTab(tabId)
        val card = cards.firstOrNull { it.cardId == cardId } ?: return false
        if (DashboardCards.parseType(card.type) != CardType.METRIC) return false
        val others = cards.filterNot { it.cardId == cardId }
        if (DashboardCards.isDuplicate(CardType.METRIC, sourceKey, metricKey, others)) {
            return false
        }
        return runCatching {
            store.saveCard(card.copy(sourceKey = sourceKey, metricKey = metricKey))
        }.isSuccess
    }

    /**
     * 对应桥方法 `panel.tab.restore`（S2）。
     *
     * 两种情况：
     * - 页签表被清空 → 重新写入默认页签与默认卡片（`ensureInitialized` 的判空口径）
     * - 页签还在但都被隐藏 → 把内置页签重新打开；用户自建页签保持用户自己的选择
     *
     * 不删除、不改名、不重排，避免「恢复默认」变成一次不可预期的重置。
     */
    suspend fun restoreTabs(): Boolean {
        val tabs = store.getTabs()
        if (tabs.isEmpty()) {
            DashboardLayout.ensureInitialized(store)
            return true
        }
        for (tab in tabs) {
            if (tab.isBuiltin && !tab.enabled) store.setTabEnabled(tab.tabId, true)
        }
        return true
    }

    /**
     * 对应桥方法 `panel.card.enabled`（M5b-B）。
     *
     * 只管显隐，不动 order：关掉再打开要回到原位，而不是跳到末尾。
     * 协议里只带 cardId，所以先跨页签找一遍确认存在，避免把 false 当成成功。
     */
    suspend fun setCardEnabled(cardId: String, enabled: Boolean): Boolean {
        val exists = store.getTabs().any { tab ->
            store.getCardsByTab(tab.tabId).any { it.cardId == cardId }
        }
        if (!exists) return false
        store.setCardEnabled(cardId, enabled)
        return true
    }

    /**
     * 对应桥方法 `panel.card.move`（M5b-B）。
     *
     * [to] 是页签内的目标下标，越界时夹紧——拖动期间列表可能刚被别处改过。
     * 每次按 cardId 重新定位并整体重写 order，避免老数据里重复/空洞的序号被留下来。
     */
    suspend fun moveCard(tabId: String, cardId: String, to: Int): Boolean {
        val cards = store.getCardsByTab(tabId).toMutableList()
        val from = cards.indexOfFirst { it.cardId == cardId }
        if (from < 0) return false
        val target = to.coerceIn(0, cards.lastIndex)
        if (from == target) return true
        cards.add(target, cards.removeAt(from))
        cards.forEachIndexed { index, card ->
            if (card.order != index) store.setCardOrder(card.cardId, index)
        }
        return true
    }

    /**
     * 对应桥方法 `panel.card.moveTab`（M5b-B）。
     *
     * 目标页签已有「同样的」卡时放弃：非指标卡会被唯一索引挡住、卡片凭空消失，
     * 指标卡则会多出一个重复数字。搬成功后在源页签补上空洞。
     */
    suspend fun moveCardToTab(cardId: String, fromTabId: String, toTabId: String): Boolean {
        if (fromTabId == toTabId) return false
        if (!DashboardCards.isCardTab(toTabId)) return false
        val card = store.getCardsByTab(fromTabId)
            .firstOrNull { it.cardId == cardId } ?: return false
        val type = DashboardCards.parseType(card.type) ?: return false
        val target = store.getCardsByTab(toTabId)
        if (DashboardCards.isDuplicate(type, card.sourceKey, card.metricKey, target)) {
            return false
        }
        store.saveCard(
            card.copy(tabId = toTabId, order = (target.maxOfOrNull { it.order } ?: -1) + 1),
        )
        store.getCardsByTab(fromTabId).forEachIndexed { index, row ->
            if (row.order != index) store.setCardOrder(row.cardId, index)
        }
        return true
    }

    /**
     * 对应桥方法 `panel.card.config`（M5b-B/D）。
     *
     * 只覆盖配置字段，不动位置与绑定。图表卡额外校验配置能否渲染：
     * 存进一份画不出来的配置，用户只会看到「配置已损坏」，不如当场拒绝。
     * 其他卡片仍按原样落库。
     */
    suspend fun updateCardConfig(tabId: String, cardId: String, configJson: String): Boolean {
        val card = store.getCardsByTab(tabId)
            .firstOrNull { it.cardId == cardId } ?: return false
        if (DashboardCards.parseType(card.type) == CardType.CHART) {
            val config = ChartConfigCodec.decode(configJson) ?: return false
            if (!config.isRenderable()) return false
        }
        return runCatching {
            store.saveCard(card.copy(configJson = configJson))
        }.isSuccess
    }

    /**
     * 对应桥方法 `panel.chart.data`（M5b-D）。
     *
     * 按页签批量读图表卡：每张卡各读自己的时间窗，读取失败折进各卡的 `state`，
     * 不让一张坏卡拖垮整页。未装配面板后端时返回空表，与 `panelOverview` 的降级口径一致。
     */
    suspend fun chartData(tabId: String): Map<String, ChartCardDataDto> {
        val panelScope = scope ?: return emptyMap()
        val cards = store.getCardsByTab(tabId)
            .filter { DashboardCards.parseType(it.type) == CardType.CHART }
        if (cards.isEmpty()) return emptyMap()
        val service = ChartCardService(panelScope)
        val today = Dates.todayString()
        return buildMap {
            cards.forEach { card ->
                put(
                    card.cardId,
                    service.read(
                        tabId = tabId,
                        cardId = card.cardId,
                        configJson = card.configJson,
                        today = today,
                    ).toDto(),
                )
            }
        }
    }

    /** 对应桥方法 `panel.chart.sources`（M5b-D）。未装配面板后端时为空 */
    suspend fun chartSources(): List<ChartSourceDto> =
        scope?.let { ChartCardService(it).sources() } ?: emptyList()
}

private fun DashboardTab.toDto(): PanelTabDto = PanelTabDto(
    tabId = tabId,
    name = name,
    order = order,
    isBuiltin = isBuiltin,
    enabled = enabled,
    // 内置页签的路由从固定清单反查；认不出（已下线）时按用户页签处理
    route = if (isBuiltin) BuiltinTabs.byTabId(tabId)?.route else null,
)

private fun DashboardCard.toDto(): PanelCardDto = PanelCardDto(
    cardId = cardId,
    type = type,
    tabId = tabId,
    order = order,
    sourceKey = sourceKey,
    metricKey = metricKey,
    configJson = configJson,
    enabled = enabled,
)
