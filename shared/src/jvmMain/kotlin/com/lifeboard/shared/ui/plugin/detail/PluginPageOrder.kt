package com.lifeboard.shared.ui.plugin.detail

import com.lifeboard.plugin.api.ColumnNode
import com.lifeboard.plugin.api.PluginNode

/**
 * 详情页顶层块的顺序。
 *
 * 详情页固定由四类块组成：插件信息、全部数据、插件自定义块（可能多个）、操作。
 * 每一块都有稳定 id，用户拖动排序时只动这一串 id，不去改插件给的节点树。
 *
 * ## 为什么不复用 `plugin.blockOrder`
 *
 * 那个键只覆盖「插件树根节点的 children」，信息块、数据块、操作块不在其中。
 * 把它扩成页面级会导致旧偏好语义不明；这里新开 `plugin.pageOrder.<pluginId>`，
 * 旧键只作为首次迁移的来源。
 */

/** 页面级块顺序的持久化键前缀 */
internal const val PAGE_ORDER_KEY_PREFIX = "plugin.pageOrder."

internal const val PAGE_BLOCK_INFO = "info"
internal const val PAGE_BLOCK_ALL_DATA = "allData"
internal const val PAGE_BLOCK_ACTIONS = "actions"

/** 插件自定义块的 id 前缀；后面接 [nodeKey] */
private const val PLUGIN_BLOCK_PREFIX = "plugin:"

/** 插件节点在页面上的块 id */
internal fun pluginBlockId(node: PluginNode, index: Int): String =
    PLUGIN_BLOCK_PREFIX + nodeKey(node, index)

/**
 * 参与排序的插件节点：根是 column 时是它的 children，否则整棵根当成一块。
 *
 * 默认顺序、键映射与渲染都从这里取，保证「有几块」的判断只有一处。
 */
internal fun pageNodes(root: PluginNode?): List<PluginNode> =
    (root as? ColumnNode)?.children ?: listOfNotNull(root)

/** 默认顺序：信息 → 全部数据 → 插件子块（按插件给的顺序）→ 操作 */
internal fun defaultPageOrder(pluginNodes: List<PluginNode>): List<String> =    buildList {
        add(PAGE_BLOCK_INFO)
        add(PAGE_BLOCK_ALL_DATA)
        pluginNodes.forEachIndexed { index, node -> add(pluginBlockId(node, index)) }
        add(PAGE_BLOCK_ACTIONS)
    }

/**
 * 按保存的顺序重排。
 *
 * - 保存顺序里没有的块（新增的插件子块）保持默认相对位置排在后面；
 * - 保存顺序里多余的（插件已删除的块）忽略。
 */
internal fun applyPageOrder(defaultOrder: List<String>, savedOrder: List<String>): List<String> {
    if (savedOrder.isEmpty()) return defaultOrder
    val rank = savedOrder.withIndex().associate { it.value to it.index }
    return defaultOrder.sortedWith(
        compareBy({ rank[it] ?: Int.MAX_VALUE }, { defaultOrder.indexOf(it) }),
    )
}

/** 拖动结束：把 [from] 移到 [to]，越界或原地不动时原样返回 */
internal fun movePageOrder(order: List<String>, from: Int, to: Int): List<String> {
    if (from == to || from !in order.indices || to !in order.indices) return order
    val moved = order.toMutableList()
    val item = moved.removeAt(from)
    moved.add(to, item)
    return moved
}

/**
 * 旧偏好迁移：`plugin.blockOrder` 里只有插件子块的顺序。
 *
 * 保留信息块在最前、操作块在最后的位置，只重排中间的插件子块，
 * 让老用户升上来后看到顺序没有突然乱掉。返回值可直接作为页面顺序保存。
 */
internal fun migratePluginOrder(defaultOrder: List<String>, savedPluginOrder: List<String>): List<String> {
    if (savedPluginOrder.isEmpty()) return defaultOrder
    val rank = savedPluginOrder.withIndex().associate { it.value to it.index }
    val pluginIds = defaultOrder.filter { it.startsWith(PLUGIN_BLOCK_PREFIX) }
    val sortedPlugins = pluginIds.sortedWith(
        compareBy(
            { rank[it.removePrefix(PLUGIN_BLOCK_PREFIX)] ?: Int.MAX_VALUE },
            { pluginIds.indexOf(it) },
        ),
    )
    val others = defaultOrder.filterNot { it.startsWith(PLUGIN_BLOCK_PREFIX) }
    // 恢复默认位置：信息与全部数据在前，操作在最后
    return others.filter { it != PAGE_BLOCK_ACTIONS } + sortedPlugins + PAGE_BLOCK_ACTIONS
}
