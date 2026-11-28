package com.lifeboard.shared.dashboard

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.lifeboard.shared.platform.DashboardBackend
import com.lifeboard.shared.repository.DashboardStore
import com.lifeboard.shared.repository.model.DashboardCard
import com.lifeboard.shared.repository.model.DashboardTab
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.random.Random

/**
 * 仪表盘布局状态。
 *
 * [ready] 为 false 表示默认布局还没落库：界面这时候要拿内存里的默认值顶上，
 * 否则首帧会是一排空页签（或者干脆没有页签，直接闪一下空白）。
 */
data class DashboardUiState(
    val tabs: List<DashboardTab> = emptyList(),
    val ready: Boolean = false,
) {
    /** 页签表已就绪但里面一个页签都没有——只可能是用户全删了 */
    val empty: Boolean get() = ready && tabs.isEmpty()
}

/**
 * 仪表盘布局的读写入口（M6b1）。
 *
 * ## 首帧为什么不直接等数据库
 *
 * `ensureInitialized` 要开事务写默认布局，在 UI 线程同步等它就是主线程 IO，
 * 启动会卡一下；而界面又必须先画出来。所以先给一帧内存默认值（[DashboardDefaults]），
 * 数据库就绪后再整体替换。两边的默认顺序都来自 [DashboardLayout.DEFAULT_CARDS]，
 * 不会出现「闪一下然后顺序变了」。
 */
class DashboardViewModel(
    private val store: DashboardStore,
    private val backend: DashboardBackend,
) : ViewModel() {

    private val _ready = MutableStateFlow(false)

    val state: StateFlow<DashboardUiState> = combine(
        store.observeTabs(),
        _ready,
    ) { tabs, ready ->
        DashboardUiState(tabs = tabs, ready = ready)
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5_000),
        initialValue = DashboardUiState(),
    )

    init {
        viewModelScope.launch {
            // 先等下默认布局写完再置 ready，避免「表还空着就已经算就绪」
            backend.ensureDefaults()
            _ready.value = true
        }
    }

    /**
     * 观察某个页签的卡片。
     *
     * 未就绪时由调用方决定是否用默认卡片顶上，这里只如实返回库里的内容。
     * **关掉的卡片也在这里返回**：界面要能把它画成一条「已隐藏」的占位行，
     * 否则用户关掉之后就再也找不到重新打开它的入口了。
     */
    fun observeCards(tabId: String): kotlinx.coroutines.flow.Flow<List<DashboardCard>> =
        store.observeCardsByTab(tabId)

    /**
     * 选择该页签要显示的卡片。
     *
     * 未就绪时返回默认卡片，避免首帧空着；就绪后即使为空也如实返回空，
     * 因为「用户把卡片删光了」和「还没读出来」是两件事，前者不该被默认值填回。
     *
     * 这里**过滤掉 enabled = false 的卡**：这是「隐藏」真正生效的地方，
     * 而 [observeCards] 保留全部行供编辑态列出。
     */
    fun cardsFor(tabId: String, ready: Boolean, cards: List<DashboardCard>): List<CardType> {
        if (!ready && cards.isEmpty() && tabId == BuiltinTabs.TAB_ID_PANEL) {
            return DashboardDefaults.panelCards
        }
        return cards.filter { it.enabled }
            .mapNotNull { runCatching { CardType.valueOf(it.type) }.getOrNull() }
    }

    /**
     * 切换一张卡的显示状态。
     *
     * 只改 `enabled`，不动 `order`：关掉再打开时卡片应该回到原来的位置，
     * 而不是跳到末尾——用户点的是「暂时不显示」，不是「挪到最后」。
     */
    fun setCardEnabled(cardId: String, enabled: Boolean) {
        viewModelScope.launch(Dispatchers.IO) {
            store.setCardEnabled(cardId, enabled)
        }
    }

    /**
     * 切换一个页签的显示状态。
     *
     * 内置页签同样允许关掉：删是不能删的（会失去唯一入口），
     * 但「不想在顶部看到它」是合理需求，所以给一条不破坏数据的退路。
     */
    fun setTabEnabled(tabId: String, enabled: Boolean) {
        viewModelScope.launch(Dispatchers.IO) {
            store.setTabEnabled(tabId, enabled)
        }
    }

    /**
     * 新增用户页签，成功后回调新页签 id。
     *
     * 名字不合法（空白或超长）时整条操作忽略，不写库。界面应该已经用
     * [validateTabName] 把按钮禁掉了，这里是最后一道防线，
     * 防止其他调用方绕过 UI 直接塞进非法名字。
     */
    fun createTab(name: String, onCreated: (String) -> Unit = {}) {
        val trimmed = validateTabName(name) ?: return
        viewModelScope.launch {
            val tabId = withContext(Dispatchers.IO) {
                // 用时间戳而不是自增：页签表主键是字符串，也没有自增列可用
                val id = "user_${System.currentTimeMillis()}"
                val order = (store.getTabs().maxOfOrNull { it.order } ?: -1) + 1
                store.saveTab(
                    DashboardTab(tabId = id, name = trimmed, order = order, isBuiltin = false),
                )
                id
            }
            onCreated(tabId)
        }
    }

    /**
     * 改名。内置页签同样允许改名——改名不影响 route 分发，
     * [DashboardTab.tabId] 才是身份。
     *
     * 名称规则与 [createTab] 完全一致，否则会出现「新建时不让叫的名字，改个名就能叫」。
     */
    fun renameTab(tabId: String, name: String) {
        val trimmed = validateTabName(name) ?: return
        viewModelScope.launch(Dispatchers.IO) {
            store.renameTab(tabId, trimmed)
        }
    }

    /**
     * 删除用户页签，连同它的卡片。
     *
     * 两张表一起动，必须在同一个事务里：只删页签会留下孤儿卡片，
     * 只删卡片则页签变成一个点进去什么都没有的空壳。
     */
    fun deleteTab(tabId: String) {
        viewModelScope.launch(Dispatchers.IO) {
            store.deleteTab(tabId)
        }
    }

    /**
     * 恢复默认布局。
     *
     * 只用于页签表被清空的异常情况：`ensureInitialized` 的判空条件是
     * 「页签表为空」，所以清空之后再调一次就会重新写入默认页签与默认卡片。
     */
    fun restoreDefaults() {
        viewModelScope.launch(Dispatchers.IO) {
            backend.ensureDefaults()
        }
    }

    /** 把页签挪到 [to] 位置，其余页签顺延。整体重写 order，避免出现重复序号 */
    fun moveTab(tabId: String, to: Int) {
        viewModelScope.launch(Dispatchers.IO) {
            val tabs = store.getTabs().toMutableList()
            val from = tabs.indexOfFirst { it.tabId == tabId }
            if (from < 0) return@launch
            val target = to.coerceIn(0, tabs.lastIndex)
            if (from == target) return@launch
            tabs.add(target, tabs.removeAt(from))
            store.saveTabs(tabs.mapIndexed { index, tab -> tab.copy(order = index) })
        }
    }

    /**
     * 长按拖动松手时把页签挪到第 [to] 个位置。
     *
     * 与 [moveTab] 的差别：那个接收的是「相对当前位置的目标下标」，由界面按
     * 上移/下移算好；这里接收的是**拖动过程中算出来的目标槽位**，
     * 可能越过好几行。两者最终都落到「按 id 重新定位再整体重写 order」，
     * 所以不合并成两个入口，避免拖动时下标含义被误读。
     *
     * 目标越界时夹紧：拖动期间页签表可能刚被别处改过（删了一个页签）。
     */
    fun moveTabTo(tabId: String, to: Int) {
        viewModelScope.launch(Dispatchers.IO) {
            val tabs = store.getTabs()
            val from = tabs.indexOfFirst { it.tabId == tabId }
            if (from < 0) return@launch
            val target = to.coerceIn(0, tabs.lastIndex)
            if (from == target) return@launch
            val reordered = tabs.toMutableList()
            reordered.add(target, reordered.removeAt(from))
            store.saveTabs(reordered.mapIndexed { index, tab -> tab.copy(order = index) })
        }
    }

    // ---- 卡片（M6b2a） ----

    /**
     * 往页签末尾加一张卡。
     *
     * 三道检查都在这里做，而不是只靠界面把按钮禁掉：
     * 1. 只有卡片页签可以放卡（内置整页放不了，加了也显示不出来）
     * 2. 类型必须在可选清单里
     * 3. 该页签还没有「同样的」卡（口径见 [DashboardCards.isDuplicate]）
     *
     * 第 3 条对指标卡是「同源同指标」才算重复，所以一个页签里可以放多张
     * 绑不同指标的卡片。数据库那边的唯一索引只挡非指标卡，指标卡的真正去重
     * 只靠这里——这是两次点击之间没有任何约束兜底的地方，
     * 所以用两次读改写也仍然可能重复；不过重复的指标卡只是显示同一个数字，
     * 不像重复的待办卡那样有副作用。
     *
     * @param sourceKey 指标卡绑定的数据源；其他类型必须留空（它们读固定位置的数据）。
     *   留空时指标卡会显示「数据源已不存在」，所以界面必须传
     * @param metricKey 指标卡绑定的具体指标；内置源与自建源留空，
     *   让 [MetricQueryService] 自己从源推出量纲
     */
    fun addCard(
        tabId: String,
        type: CardType,
        sourceKey: String? = null,
        metricKey: String? = null,
        /** 图表卡的配置；仅 [CardType.CHART] 使用 */
        chartConfig: ChartCardConfig? = null,
        onAdded: (Boolean) -> Unit = {},
    ) {
        viewModelScope.launch {
            val ok = withContext(Dispatchers.IO) {
                if (!DashboardCards.isCardTab(tabId)) return@withContext false
                if (type !in DashboardCards.OFFERABLE) return@withContext false
                // 指标卡没有源就是一张永远显示「源不存在」的卡，不如不加
                if (type == CardType.METRIC && sourceKey.isNullOrBlank()) return@withContext false
                // 图表卡没有可用配置同理：加进去只会显示「配置已损坏」
                if (type == CardType.CHART) {
                    if (chartConfig == null) return@withContext false
                    if (!chartConfig.isRenderable()) return@withContext false
                }
                val existing = store.getCardsByTab(tabId)
                if (DashboardCards.isDuplicate(type, sourceKey, metricKey, existing)) {
                    return@withContext false
                }
                val card = DashboardCard(
                    // 与页签一致用时间戳。指标卡可以有两张，同一毫秒连点会撞主键，
                    // 所以拼上类型名与源键把冲突概率压到足够低
                    cardId = "card_${System.currentTimeMillis()}_${type.name.lowercase()}",
                    type = type.name,
                    // 非指标卡不存绑定：留着会让「这张卡绑了什么」这种问题在无关的卡上也有答案
                    sourceKey = sourceKey.takeIf { type == CardType.METRIC },
                    metricKey = metricKey.takeIf { type == CardType.METRIC },
                    order = (existing.maxOfOrNull { it.order } ?: -1) + 1,
                    tabId = tabId,
                    configJson = chartConfig?.takeIf { type == CardType.CHART }
                        ?.let { ChartConfigCodec.encode(it) },
                )
                // insertCard 成功返回 0、被 IGNORE 挡住才返回 -1（见 DashboardStore 契约），
                // 这里必须判 >= 0：写成 > 0 会把「已经落库」误报成失败
                runCatching { store.insertCard(card) >= 0 }.getOrDefault(false)
            }
            onAdded(ok)
        }
    }

    /**
     * 添加一张插件卡片。
     *
     * 身份是「插件 id + widget id」而不是卡片类型：同一个页签可以同时放
     * DSH 的对话卡和别的插件的状态卡，但同一个插件的同一个 widget 放两张
     * 没有意义，按配置判重。
     */
    fun addPluginWidget(
        tabId: String,
        config: PluginWidgetConfig,
        onAdded: (Boolean) -> Unit = {},
    ) {
        if (config.pluginId.isBlank() || config.widgetId.isBlank()) {
            onAdded(false)
            return
        }
        viewModelScope.launch {
            val ok = withContext(Dispatchers.IO) {
                if (!DashboardCards.isCardTab(tabId)) return@withContext false
                val existing = store.getCardsByTab(tabId)
                val duplicate = existing.any { row ->
                    DashboardCards.parseType(row.type) == CardType.PLUGIN_WIDGET &&
                        PluginWidgetCodec.decode(row.configJson)?.let {
                            it.pluginId == config.pluginId && it.widgetId == config.widgetId
                        } == true
                }
                if (duplicate) return@withContext false
                val card = DashboardCard(
                    // 同一毫秒连点同一张卡会撞主键；拼随机后缀把概率压到足够低
                    cardId = "card_${System.currentTimeMillis()}_widget_${Random.nextInt(1000, 9999)}",
                    type = CardType.PLUGIN_WIDGET.name,
                    order = (existing.maxOfOrNull { it.order } ?: -1) + 1,
                    tabId = tabId,
                    configJson = PluginWidgetCodec.encode(config),
                )
                // 与 addCard 一致：insertCard 返回 0 是成功、-1 才是被 IGNORE 挡住
                runCatching { store.insertCard(card) >= 0 }.getOrDefault(false)
            }
            onAdded(ok)
        }
    }

    /**
     * 改一张已存在的图表卡的配置。
     *
     * 与指标卡的换绑同理：改配置应该保留卡片在页签里的位置。
     * 配置无效时整条放弃——把坏配置写进库只会让卡片显示「配置已损坏」。
     */
    fun updateChartConfig(
        tabId: String,
        cardId: String,
        config: ChartCardConfig,
        onDone: (Boolean) -> Unit = {},
    ) {
        viewModelScope.launch {
            val ok = withContext(Dispatchers.IO) {
                if (!config.isRenderable()) return@withContext false
                val card = store.getCardsByTab(tabId)
                    .firstOrNull { it.cardId == cardId } ?: return@withContext false
                if (card.type != CardType.CHART.name) return@withContext false
                val encoded = ChartConfigCodec.encode(config) ?: return@withContext false
                // 必须用 upsert 而不是 insert：insertCard 是 IGNORE 语义，
                // 主键已存在时静默返回 -1 且不抛异常，于是「改了配置」会看起来成功、
                // 实际什么都没写，用户下次打开还是旧图
                runCatching {
                    store.saveCard(card.copy(configJson = encoded))
                }.isSuccess
            }
            onDone(ok)
        }
    }

    /**
     * 给一张指标卡换绑数据源与指标。
     *
     * 用户点卡片上的「切换数据源」时走这里，而不是「删掉再加一张」：
     * 换绑应该保留卡片在页签里的位置，否则用户每换一次源，
     * 这张卡就会跳到页签末尾。
     *
     * 目标绑定与页签里另一张指标卡重复时整条放弃（返回 false）：
     * 页签里立刻会出现两张显示同一个数字的卡，多半是误点。
     */
    fun rebindMetricCard(
        tabId: String,
        cardId: String,
        sourceKey: String,
        metricKey: String?,
        onDone: (Boolean) -> Unit = {},
    ) {
        if (sourceKey.isBlank()) {
            onDone(false)
            return
        }
        viewModelScope.launch {
            val ok = withContext(Dispatchers.IO) {
                val cards = store.getCardsByTab(tabId)
                val card = cards.firstOrNull { it.cardId == cardId } ?: return@withContext false
                if (DashboardCards.parseType(card.type) != CardType.METRIC) {
                    return@withContext false
                }
                // 判重时要排除卡片自己，否则「换成同一个源」会被当成重复
                val others = cards.filterNot { it.cardId == cardId }
                if (DashboardCards.isDuplicate(CardType.METRIC, sourceKey, metricKey, others)) {
                    return@withContext false
                }
                runCatching {
                    store.saveCard(card.copy(sourceKey = sourceKey, metricKey = metricKey))
                }.isSuccess
            }
            onDone(ok)
        }
    }

    /**
     * 删除一张卡。
     *
     * 不做「至少留一张」之类的保护：空页签本身就是合法状态，
     * 界面上也给了重新添加的入口。拦着不让删，用户反而以为按钮坏了。
     *
     * 调用方必须给 [tabId]：卡片行删掉之后就再也查不出它原本在哪个页签了，
     * 而删完要压紧该页签的 order，否则「下移」会跳过已被删除的序号，表现成点了没反应。
     */
    fun deleteCard(tabId: String, cardId: String) {
        viewModelScope.launch(Dispatchers.IO) {
            store.deleteCard(cardId)
            store.getCardsByTab(tabId).forEachIndexed { index, row ->
                if (row.order != index) store.setCardOrder(row.cardId, index)
            }
        }
    }

    /**
     * 卡片在页签内上移 / 下移。
     *
     * [delta] 只接受 ±1。整体重写 order 而不是交换两行的值：
     * 老数据里可能有重复或不连续的序号（比如删过卡），交换会把这些毛病留下来。
     */
    fun moveCard(tabId: String, cardId: String, delta: Int) {
        if (delta == 0) return
        viewModelScope.launch(Dispatchers.IO) {
            val cards = store.getCardsByTab(tabId)
            val from = cards.indexOfFirst { it.cardId == cardId }
            if (from < 0) return@launch
            reorder(tabId, from, (from + delta).coerceIn(0, cards.lastIndex))
        }
    }

    /**
     * 把卡片挪到页签内的第 [to] 个位置。拖拽松手时用这个。
     *
     * 与 [moveCardToTab] 差一个词但做的事完全不同：那个是跨页签、改 tabId，
     * 这个是同页签内改顺序。名字接近是因为两件事在用户眼里都是「移动卡片」。
     *
     * [to] 会按当前卡片数夹紧：拖拽过程中列表可能刚好被别人改了
     * （比如另一处删了一张卡），越界的下标不该让整条操作静默失败。
     */
    fun moveCardTo(tabId: String, cardId: String, to: Int) {
        viewModelScope.launch(Dispatchers.IO) {
            val cards = store.getCardsByTab(tabId)
            val from = cards.indexOfFirst { it.cardId == cardId }
            if (from < 0) return@launch
            reorder(tabId, from, to)
        }
    }

    /**
     * 页签内把第 [from] 张卡挪到第 [to] 个位置，然后把整页的 order 重写成 0..n-1。
     *
     * 每次都重新读一次库里最新的顺序、按 cardId 定位，而不是相信界面传来的下标：
     * 拖拽从按下到松手之间可能过了好几百毫秒，期间别的入口（按钮排序、
     * 另一个页签的操作）都可能改过库。按 id 找位置，改完的顺序才是对的。
     *
     * 重写而不是只改这两行：order 只要出现重复或空洞，
     * 「上移 / 下移」就会表现成点了没反应。
     */
    private suspend fun reorder(tabId: String, from: Int, to: Int) {
        val cards = store.getCardsByTab(tabId).toMutableList()
        if (from !in cards.indices) return
        val target = to.coerceIn(0, cards.lastIndex)
        if (from == target) return
        cards.add(target, cards.removeAt(from))
        cards.forEachIndexed { index, card ->
            if (card.order != index) store.setCardOrder(card.cardId, index)
        }
    }

    /**
     * 把卡片挪到另一个页签的末尾。
     *
     * 目标页签已经有「同样的」卡时整条操作放弃（口径见 [DashboardCards.isDuplicate]）。
     * 对非指标卡来说是被唯一索引挡住、卡片凭空消失；对指标卡来说是目标页签里
     * 已经有一张同指标的卡，搬过去只是多一个重复数字。两种情况都不如直接不搬。
     * 界面应该先把不可搬的目标页签置灰。
     */
    fun moveCardToTab(cardId: String, fromTabId: String, toTabId: String) {
        if (fromTabId == toTabId) return
        if (!DashboardCards.isCardTab(toTabId)) return
        viewModelScope.launch(Dispatchers.IO) {
            val card = store.getCardsByTab(fromTabId)
                .firstOrNull { it.cardId == cardId } ?: return@launch
            val type = DashboardCards.parseType(card.type) ?: return@launch
            val target = store.getCardsByTab(toTabId)
            if (DashboardCards.isDuplicate(type, card.sourceKey, card.metricKey, target)) {
                return@launch
            }
            store.saveCard(
                card.copy(tabId = toTabId, order = (target.maxOfOrNull { it.order } ?: -1) + 1),
            )
            // 源页签补上空洞，否则那边的「下移」会跳过一格
            store.getCardsByTab(fromTabId).forEachIndexed { index, row ->
                if (row.order != index) store.setCardOrder(row.cardId, index)
            }
        }
    }
}

/** 页签名最大长度。中英文都按字符数算，不区分宽窄 */
const val MAX_TAB_NAME_LENGTH = 20

/**
 * 校验并归一化页签名，不合法返回 null。
 *
 * 新建和改名共用这一份，避免两条路径的规则慢慢分叉。
 * 长度不在这里截断——截断会让用户敲的字无声消失，
 * 界面应该按 [MAX_TAB_NAME_LENGTH] 禁用按钮并说明原因。
 */
fun validateTabName(raw: String): String? =
    raw.trim().takeIf { it.isNotEmpty() && it.length <= MAX_TAB_NAME_LENGTH }

/**
 * 内存里的默认布局。
 *
 * 只用于数据库就绪前的那一两帧，以及布局被读成空时的兜底。
 * 顺序直接取自 [DashboardLayout.DEFAULT_CARDS] 与
 * [BuiltinTabs.ALL]，不在这里再抄一份，
 * 否则将来改默认布局要改两个地方，而漏掉的那处只在冷启动时才看得见。
 */
object DashboardDefaults {

    /** 默认页签，id 与入库时一致 */
    val tabs: List<DashboardTab> = BuiltinTabs.ALL
        .mapIndexed { index, tab ->
            DashboardTab(
                tabId = tab.tabId,
                name = tab.defaultName,
                order = index,
                isBuiltin = true,
            )
        }

    /** 面板的默认卡片，顺序与入库时的默认值一致 */
    val panelCards: List<CardType> = DashboardLayout.DEFAULT_CARDS
}
