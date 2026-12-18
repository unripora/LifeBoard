package com.lifeboard.shared.ui.plugin.detail

import com.lifeboard.plugin.api.BindingRef
import com.lifeboard.plugin.api.Bound
import com.lifeboard.plugin.api.ButtonNode
import com.lifeboard.plugin.api.CollapsibleNode
import com.lifeboard.plugin.api.ColumnNode
import com.lifeboard.plugin.api.GridNode
import com.lifeboard.plugin.api.InputNode
import com.lifeboard.plugin.api.ListNode
import com.lifeboard.plugin.api.PickerNode
import com.lifeboard.plugin.api.PluginNode
import com.lifeboard.plugin.api.RowNode
import com.lifeboard.plugin.api.SelectNode
import com.lifeboard.plugin.api.SheetNode
import com.lifeboard.plugin.api.SliderNode
import com.lifeboard.plugin.api.TabsNode
import com.lifeboard.plugin.api.ToggleNode
import com.lifeboard.plugin.api.WhenNode

/**
 * 从节点树里收集所有绑定引用（深度优先）。
 *
 * 用途是判断「要不要装配某个数据源」：树里出现 `session:*` 就说明插件
 * 想要会话数据，此时才需要启动会话控制器。做成纯函数以便直接单测
 * 「嵌套在可折叠块里的绑定也能被发现」。
 */
fun collectBindingRefs(root: PluginNode?): Set<BindingRef> {
    val refs = linkedSetOf<BindingRef>()
    fun visit(node: PluginNode) {
        when (node) {
            is com.lifeboard.plugin.api.ColumnNode -> node.children.forEach(::visit)
            is com.lifeboard.plugin.api.RowNode -> node.children.forEach(::visit)
            is com.lifeboard.plugin.api.CollapsibleNode -> node.children.forEach(::visit)
            is com.lifeboard.plugin.api.SheetNode -> node.children.forEach(::visit)
            is WhenNode -> {
                // 条件本身也是绑定：树里出现 `when` + 某个源，就要把那个源装配起来
                node.condition.addRefTo(refs)
                node.children.forEach(::visit)
                node.fallback.forEach(::visit)
            }
            is GridNode -> node.children.forEach(::visit)
            is TabsNode -> node.children.forEach(::visit)
            is com.lifeboard.plugin.api.TextNode -> node.body.addRefTo(refs)
            is com.lifeboard.plugin.api.StatusCardNode -> node.value.addRefTo(refs)
            is com.lifeboard.plugin.api.InputNode -> {
                (node.enabled as? Bound.Ref)?.let { it.ref.toRefOrNull()?.let(refs::add) }
                node.submitTo?.let(refs::add)
            }
            is com.lifeboard.plugin.api.ListNode -> {
                (node.items as? Bound.Ref)?.let { it.ref.toRefOrNull()?.let(refs::add) }
                (node.items as? Bound.Static)?.value?.forEach { item -> item.forEach(::visit) }
                // 整行点击的回传标识不参与「要不要装配数据源」的判定，
                // 所以这里只收绑定，不收 actionId
            }
            is com.lifeboard.plugin.api.ChatNode -> {
                node.messages.addRefTo(refs)
            }
            is com.lifeboard.plugin.api.PickerNode -> {
                node.candidates.addRefTo(refs)
            }
            else -> Unit
        }
    }
    root?.let(::visit)
    return refs
}

private fun Bound<*>.addRefTo(into: MutableSet<BindingRef>) {
    if (this is Bound.Ref) (this as Bound.Ref<*>).ref.toRefOrNull()?.let(into::add)
}

private fun String.toRefOrNull(): BindingRef? = BindingRef.parse(this)

/**
 * 找出某个 actionId 对应的可读文案。
 *
 * 任务中心只拿到 actionId（`sync_now`、`backfill` 这类机器标识），直接写进任务标题
 * 用户看不懂，写「插件操作」又不知道具体做了什么。树上的按钮/交互节点本来就有
 * 人话标签，这里按 actionId 找回它，作为任务的标题。
 *
 * @return 找不到时返回 null，由调用方决定兜底文案
 */
fun labelOfAction(root: PluginNode?, actionId: String): String? {
    if (root == null) return null
    var found: String? = null

    fun visit(node: PluginNode) {
        if (found != null) return
        when (node) {
            is ColumnNode -> node.children.forEach(::visit)
            is RowNode -> node.children.forEach(::visit)
            is CollapsibleNode -> node.children.forEach(::visit)
            is SheetNode -> node.children.forEach(::visit)
            is WhenNode -> {
                node.children.forEach(::visit)
                node.fallback.forEach(::visit)
            }
            is GridNode -> node.children.forEach(::visit)
            is TabsNode -> node.children.forEach(::visit)
            is ListNode -> (node.items as? Bound.Static)?.value?.forEach { row -> row.forEach(::visit) }
            is ButtonNode -> if (node.actionId == actionId && node.label.isNotBlank()) found = node.label
            is InputNode -> if (node.actionId == actionId) found = node.submitLabel
            is SelectNode -> if (node.actionId == actionId && node.label.isNotBlank()) found = node.label
            is ToggleNode -> if (node.actionId == actionId && node.label.isNotBlank()) found = node.label
            is SliderNode -> if (node.actionId == actionId && node.label.isNotBlank()) found = node.label
            is PickerNode -> if (node.actionId == actionId && node.title.isNotBlank()) found = node.title
            else -> Unit
        }
    }

    visit(root)
    return found
}
