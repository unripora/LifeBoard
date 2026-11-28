package com.lifeboard.shared.plugin.js

import com.lifeboard.plugin.api.ColumnNode
import com.lifeboard.plugin.api.WidgetSize
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
/** `ColumnNode.widget` 的解析：它决定「哪张卡片能添加到主界面」 */
class PluginWidgetParsingTest {

    private fun column(json: String): ColumnNode {
        val root = JsUiNodeParser.parse(json).root
        assertNotNull(root, "根节点不应为 null：$json")
        return root as ColumnNode
    }

    @Test
    fun `parses widget id title and size`() {
        val node = column(
            """{"type":"column","children":[],"widget":{"id":"conversation","title":"对话","size":"large"}}""",
        )
        val widget = requireNotNull(node.widget)
        assertEquals("conversation", widget.id)
        assertEquals("对话", widget.title)
        assertEquals(WidgetSize.LARGE, widget.size)
    }

    @Test
    fun `size defaults to small`() {
        val node = column("""{"type":"column","children":[],"widget":{"id":"status"}}""")
        assertEquals(WidgetSize.SMALL, node.widget?.size)
        // title 为空时退回 id，弹窗里不会出现一行空白
        assertEquals("status", node.widget?.title)
    }

    @Test
    fun `widget without id is ignored`() {
        val node = column("""{"type":"column","children":[],"widget":{"title":"没有 id"}}""")
        assertNull(node.widget)
    }

    @Test
    fun `column without widget keeps null`() {
        val node = column("""{"type":"column","children":[]}""")
        assertNull(node.widget)
    }
}
