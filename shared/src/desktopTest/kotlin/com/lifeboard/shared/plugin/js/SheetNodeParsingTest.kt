package com.lifeboard.shared.plugin.js

import com.lifeboard.plugin.api.ChatDetailPresentation
import com.lifeboard.plugin.api.ChatNode
import com.lifeboard.plugin.api.SheetNode
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

/**
 * 悬浮窗节点与聊天处理过程展示方式的解析。
 *
 * 这两项决定「处理过程 / 待确认问题」在页面上的占用方式，
 * 解析错一个字段，界面上就会出现一屏铺开的记录。
 */
class SheetNodeParsingTest {

    private fun root(json: String) = JsUiNodeParser.parse(json).root.let {
        assertNotNull(it, "根节点不应为 null：$json")
        it
    }

    @Test
    fun `parses sheet fields and children`() {
        val node = root(
            """{"type":"sheet","title":"处理过程","triggerLabel":"查看处理过程","triggerDetail":"12 步","children":[]}""",
        ) as SheetNode
        assertEquals("处理过程", node.title)
        assertEquals("查看处理过程", node.triggerLabel)
        assertEquals("12 步", node.triggerDetail)
        assertEquals(0, node.children.size)
    }

    @Test
    fun `trigger label falls back when blank`() {
        val node = root("""{"type":"sheet","title":"处理过程","triggerLabel":"   ","children":[]}""") as SheetNode
        assertEquals("查看详情", node.triggerLabel)
    }

    @Test
    fun `chat defaults to inline presentation`() {
        val node = root("""{"type":"chat","messages":[]}""") as ChatNode
        assertEquals(ChatDetailPresentation.INLINE, node.detailPresentation)
    }

    @Test
    fun `chat can opt into sheet presentation`() {
        val node = root("""{"type":"chat","messages":[],"detailPresentation":"sheet"}""") as ChatNode
        assertEquals(ChatDetailPresentation.SHEET, node.detailPresentation)
    }
}
