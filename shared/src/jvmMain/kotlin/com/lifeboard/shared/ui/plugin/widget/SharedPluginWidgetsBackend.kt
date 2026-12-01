package com.lifeboard.shared.ui.plugin.widget

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import com.lifeboard.plugin.api.ActionResult
import com.lifeboard.plugin.api.Bound
import com.lifeboard.plugin.api.ChartNode
import com.lifeboard.plugin.api.CollapsibleNode
import com.lifeboard.plugin.api.ColumnNode
import com.lifeboard.plugin.api.ListNode
import com.lifeboard.plugin.api.PluginNode
import com.lifeboard.plugin.api.PluginWidget
import com.lifeboard.plugin.api.RowNode
import com.lifeboard.plugin.api.SheetNode
import com.lifeboard.plugin.api.SessionConfig
import com.lifeboard.shared.platform.PluginInvoker
import com.lifeboard.shared.platform.PluginWidgetEntry
import com.lifeboard.shared.platform.PluginWidgetsBackend
import com.lifeboard.shared.platform.PluginHost
import com.lifeboard.shared.plugin.session.PluginInvokerSessionEndpoint
import com.lifeboard.shared.plugin.session.PluginSessionController
import com.lifeboard.shared.plugin.session.PluginSessionRegistry
import com.lifeboard.shared.service.runCatchingCancellable
import com.lifeboard.shared.ui.plugin.detail.BoundValue
import com.lifeboard.shared.ui.plugin.detail.PluginBindingRegistry
import com.lifeboard.shared.ui.plugin.detail.PluginNodeTree
import com.lifeboard.shared.ui.plugin.detail.SessionBindingSource
import com.lifeboard.shared.ui.plugin.detail.SessionListBindingSource
import com.lifeboard.shared.ui.plugin.detail.SessionListRegistry
import com.lifeboard.shared.ui.plugin.detail.collectBindingRefs
import com.lifeboard.shared.ui.plugin.detail.resolveNodes
import com.lifeboard.shared.ui.plugin.detail.sessionBindingRequirements
import com.lifeboard.shared.ui.theme.GlassCard
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * 插件卡片的后端实现（Android 与桌面共用）。
 *
 * ## 两次 `detailUi` 的分工
 *
 * 列表时调一次，只为知道「有哪些 widget」；真正渲染时再调一次，拿到
 * 最新子树。听起来多花一次调用，但换来的是插件升级后页签里的卡片自动
 * 用新界面——缓存 UI 反而要做版本失效与迁移，代价更高。
 *
 * ## 与详情页共用会话控制器
 *
 * 通过 [PluginSessionRegistry] 取同一个控制器：详情页正连着时，页签里的
 * 对话卡不需要再握手一次；反过来也一样。绑定源也共用
 * [PluginBindingRegistry]，两边看到同一份消息。
 */
class SharedPluginWidgetsBackend(
    private val invoker: PluginInvoker,
    private val plugins: PluginHost,
) : PluginWidgetsBackend {

    override suspend fun listWidgets(): List<PluginWidgetEntry> {
        // 盘面通常已经就绪；冷启动时最多等 3 秒，不为了列卡片触发全量重扫
        val snapshot = withTimeoutOrNull(3_000) { plugins.snapshots().first { it.ready } }
            ?: return emptyList()
        val out = mutableListOf<PluginWidgetEntry>()
        for (summary in snapshot.installed) {
            if (!summary.trusted) continue
            // 首次调用要把 QuickJS 运行时拉起来，3 秒可能不够；单个插件最多等 6 秒
            val root = runCatchingCancellable {
                withTimeoutOrNull(6_000) { invoker.detailUi(summary.pluginId) }
            }.getOrNull() ?: continue
            for ((_, widget) in collectWidgets(root)) {
                out += PluginWidgetEntry(
                    pluginId = summary.pluginId,
                    pluginName = summary.displayName,
                    widgetId = widget.id,
                    title = widget.title.ifBlank { summary.displayName },
                    size = widget.size,
                )
            }
        }
        return out
    }

    override suspend fun tree(pluginId: String, widgetId: String): PluginNode? {
        // 取消原样抛出：调用方协程已取消时不能把它当成「拿不到界面」继续往下走
        val root = runCatchingCancellable {
            withContext(Dispatchers.IO) {
                withTimeoutOrNull(6_000) { invoker.detailUi(pluginId) }
            }
        }.getOrNull() ?: return null
        val found = findWidget(root, widgetId) ?: return null
        return resolveForWeb(pluginId, found)
    }

    /**
     * 把绑定节点求值成静态快照再交给 Web 壳（M6）。
     *
     * Compose 侧靠 `collectAsState` 持续重组；Web 壳拿到的是一次性 JSON，
     * 绑定源的值必须在这里同步取出（`StateFlow.value` 订阅即有值），否则前端
     * 只能看到「内容由插件提供」。求值失败时返回原始树，保证卡片不白屏。
     */
    private fun resolveForWeb(pluginId: String, node: PluginNode): PluginNode = runCatching {
        val controller = PluginSessionRegistry.controllerFor(pluginId) {
            PluginInvokerSessionEndpoint(invoker, pluginId)
        }
        startWidgetSession(pluginId, node, controller)
        val refs = collectBindingRefs(node)
        if (refs.isEmpty()) {
            node
        } else {
            val values = refs.associateWith { ref ->
                PluginBindingRegistry.sourceOf(pluginId, ref.source)
                    ?.observe(ref.key, ref.field)
                    ?.value
                    ?: BoundValue.Unavailable
            }
            resolveNodes(node) { ref -> values[ref] ?: BoundValue.Unavailable } ?: node
        }
    }.getOrDefault(node)

    /** 把输入投给会话源（M6）；未连接时返回 false，由桥层提示用户 */
    override suspend fun submitSession(pluginId: String, key: String, text: String): Boolean {
        val controller = PluginSessionRegistry.controllerFor(pluginId) {
            PluginInvokerSessionEndpoint(invoker, pluginId)
        }
        if (!controller.isActive) return false
        controller.submit(key, text)
        return true
    }

    override suspend fun action(
        pluginId: String,
        actionId: String,
        value: String?,
    ): ActionResult = withContext(Dispatchers.IO) {
        invoker.onAction(pluginId, actionId, value)
    }

    @Composable
    override fun Render(pluginId: String, widgetId: String, modifier: Modifier) {
        PluginWidgetCard(pluginId = pluginId, widgetId = widgetId, invoker = invoker, modifier = modifier)
    }

    /** 深度优先找所有带 widget 标记的卡片；嵌套在折叠块/列表里的也算 */
    private fun collectWidgets(root: PluginNode?): List<Pair<PluginNode, PluginWidget>> {
        val out = mutableListOf<Pair<PluginNode, PluginWidget>>()
        fun visit(node: PluginNode) {
            // 卡片（column）与图表（chart）都可以声明为可外置 widget
            val widget = when (node) {
                is ColumnNode -> node.widget
                is ChartNode -> node.widget
                else -> null
            }
            if (widget != null) out += node to widget
            val children = when (node) {
                is ColumnNode -> node.children
                is RowNode -> node.children
                is CollapsibleNode -> node.children
                is SheetNode -> node.children
                is ListNode -> (node.items as? Bound.Static)?.value?.flatten().orEmpty()
                else -> emptyList()
            }
            children.forEach(::visit)
        }
        root?.let(::visit)
        return out
    }
}

/**
 * 页签里的一张插件卡片。
 *
 * 只渲染 `widget` 指向的那张 `column`，不渲染整棵详情页树：插件在详情页里
 * 的其它卡片（会话选择器、操作按钮）不属于这张卡。
 */
@Composable
private fun PluginWidgetCard(
    pluginId: String,
    widgetId: String,
    invoker: PluginInvoker,
    modifier: Modifier,
) {
    val scope = rememberCoroutineScope()
    val controller = remember(pluginId) {
        PluginSessionRegistry.controllerFor(pluginId) {
            PluginInvokerSessionEndpoint(invoker, pluginId)
        }
    }
    var tree by remember(pluginId, widgetId) { mutableStateOf<PluginNode?>(null) }
    var loading by remember(pluginId, widgetId) { mutableStateOf(true) }
    var busy by remember(pluginId, widgetId) { mutableStateOf(false) }
    var problem by remember(pluginId, widgetId) { mutableStateOf<String?>(null) }

    suspend fun load() {
        loading = true
        val root = withContext(Dispatchers.IO) {
            runCatching { invoker.detailUi(pluginId) }.getOrNull()
        }
        val found = root?.let { findWidget(it, widgetId) }
        if (found == null) {
            problem = "这张卡片暂时不可用（插件缺失或已移除该模块）"
            tree = null
        } else {
            problem = null
            // 先接绑定再交树：求值时按 source 名查表，晚了会拿到一次 Unavailable
            startWidgetSession(pluginId, found, controller)
            tree = found
        }
        loading = false
    }

    LaunchedEffect(pluginId, widgetId) { load() }
    LaunchedEffect(controller) {
        // 插件主动要求重绘（例如对话卡里出现了新的待回答问题）
        controller.uiRefresh.conflate().collect { load() }
    }

    Box(modifier = modifier.fillMaxWidth()) {
        val root = tree
        when {
            loading && root == null -> CircularProgressIndicator()
            root == null -> GlassCard(modifier = Modifier.fillMaxWidth()) {
                Text(
                    problem ?: "插件卡片加载失败",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            else -> {
                val refs = remember(root) { collectBindingRefs(root) }
                val values = refs.map { ref ->
                    val flow = remember(pluginId, ref) {
                        PluginBindingRegistry.sourceOf(pluginId, ref.source)
                            ?.observe(ref.key, ref.field)
                            ?: MutableStateFlow(BoundValue.Unavailable)
                    }
                    flow.collectAsState().value
                }
                val byRef = refs.zip(values).toMap()
                val resolved = resolveNodes(root) { ref -> byRef[ref] ?: BoundValue.Unavailable }
                if (resolved != null) {
                    PluginNodeTree(
                        root = resolved,
                        busy = busy,
                        onAction = { actionId, value ->
                            scope.launch {
                                busy = true
                                val result = runCatching {
                                    withContext(Dispatchers.IO) {
                                        invoker.onAction(pluginId, actionId, value)
                                    }
                                }.getOrNull()
                                busy = false
                                if (result is ActionResult.RefreshUi) {
                                    // 直接重拉整棵树：widget 子树可能被插件替换
                                    load()
                                }
                            }
                        },
                        onSessionSubmit = { key, text -> controller.submit(key, text) },
                    )
                }
            }
        }
    }
}

/** 在整棵树里按 widget id 找卡片；找不到返回 null */
private fun findWidget(root: PluginNode, widgetId: String): PluginNode? {
    val widget = when (root) {
        is ColumnNode -> root.widget
        is ChartNode -> root.widget
        else -> null
    }
    if (widget?.id == widgetId) return root
    val children = when (root) {
        is ColumnNode -> root.children
        is RowNode -> root.children
        is CollapsibleNode -> root.children
        is SheetNode -> root.children
        is ListNode -> (root.items as? Bound.Static)?.value?.flatten().orEmpty()
        else -> emptyList()
    }
    for (child in children) {
        findWidget(child, widgetId)?.let { return it }
    }
    return null
}

/**
 * 装配这张卡片需要的会话绑定。
 *
 * 与详情页的逻辑一致：树里出现 `session:*` 才启动控制器；控制器是进程级的，
 * 页面离开后不主动 stop——详情页可能还在用同一条连接。
 */
private fun startWidgetSession(
    pluginId: String,
    root: PluginNode,
    controller: PluginSessionController,
) {
    val requirements = sessionBindingRequirements(root)
    if (requirements.sessionKeys.isEmpty() && !requirements.hasSessionList) return
    PluginBindingRegistry.attach(pluginId, SessionBindingSource(controller))
    PluginBindingRegistry.attach(
        pluginId,
        SessionListBindingSource(SessionListRegistry.storeFor(pluginId)),
    )
    val isActive = controller.isActive
    val key = requirements.selectKey(controller.activeSessionKey, isActive) ?: return
    if (!isActive || key != controller.activeSessionKey) {
        controller.startAsync(key, SessionConfig())
    }
}
