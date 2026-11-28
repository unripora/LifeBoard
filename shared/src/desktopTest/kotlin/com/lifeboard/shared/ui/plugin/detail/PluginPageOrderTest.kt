package com.lifeboard.shared.ui.plugin.detail

import com.lifeboard.plugin.api.TextNode
import kotlin.test.Test
import kotlin.test.assertEquals

/** 详情页四类块的顺序规则 */
class PluginPageOrderTest {

    private fun text(id: String) = TextNode(body = com.lifeboard.plugin.api.Bound.Static(id), id = id)

    @Test
    fun `default order puts info and all data first and actions last`() {
        val order = defaultPageOrder(listOf(text("a"), text("b")))
        assertEquals(listOf("info", "allData", "plugin:a", "plugin:b", "actions"), order)
    }

    @Test
    fun `saved order wins and unknown blocks fall to the end`() {
        val default = defaultPageOrder(listOf(text("a"), text("b")))
        val saved = listOf("actions", "plugin:b", "allData", "info", "plugin:gone")
        val applied = applyPageOrder(default, saved)
        // 保存顺序里已删除的块被忽略；新的 plugin:a 留在默认相对位置
        assertEquals(listOf("actions", "plugin:b", "allData", "info", "plugin:a"), applied)
    }

    @Test
    fun `move swaps positions and ignores out of range`() {
        val order = listOf("info", "allData", "plugin:a", "actions")
        assertEquals(listOf("allData", "info", "plugin:a", "actions"), movePageOrder(order, 0, 1))
        assertEquals(order, movePageOrder(order, 0, 0))
        assertEquals(order, movePageOrder(order, -1, 2))
        assertEquals(order, movePageOrder(order, 1, 9))
    }

    @Test
    fun `legacy plugin order only reorders plugin blocks`() {
        val default = defaultPageOrder(listOf(text("a"), text("b"), text("c")))
        val migrated = migratePluginOrder(default, listOf("c", "a", "b"))
        assertEquals(listOf("info", "allData", "plugin:c", "plugin:a", "plugin:b", "actions"), migrated)
    }
}
