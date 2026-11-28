package com.lifeboard.shared.plugin.js

import com.lifeboard.plugin.api.Bound
import com.lifeboard.plugin.api.GridNode
import com.lifeboard.plugin.api.SliderNode
import com.lifeboard.plugin.api.UnsupportedNode
import com.lifeboard.plugin.api.WhenNode
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * 滑块与布局节点（when / grid）的解析。
 *
 * 这几项是「通用底座」第一批交付：字段解析错一个，界面上就少一个可操作入口
 * 或整块内容不显示，因此把每个字段与降级分支都钉死。
 */
class SliderAndLayoutNodeTest {

    private fun root(json: String) = JsUiNodeParser.parse(json).root.let {
        assertNotNull(it, "根节点不应为 null：$json")
        it
    }

    @Test
    fun `parses slider fields`() {
        val node = assertIs<SliderNode>(
            root(
                """{"type":"slider","actionId":"set_brightness","label":"亮度","min":0,"max":100,"step":5,"value":40,"unit":"%"}""",
            ),
        )
        assertEquals("set_brightness", node.actionId)
        assertEquals("亮度", node.label)
        assertEquals(0.0, node.min)
        assertEquals(100.0, node.max)
        assertEquals(5.0, node.step)
        assertEquals(40.0, node.value)
        assertEquals("%", node.unit)
    }

    /** 没有 actionId 的滑块提交不了，按占位处理而不是画一个点了没反应的控件 */
    @Test
    fun `slider without actionId degrades to unsupported`() {
        val node = assertIs<UnsupportedNode>(root("""{"type":"slider","label":"亮度"}"""))
        assertTrue(node.type.startsWith("slider"))
    }

    @Test
    fun `parses when with binding condition`() {
        val node = assertIs<WhenNode>(
            root(
                """{"type":"when","condition":{"binding":"session:main:turnState"},"children":[{"type":"text","title":"处理中"}],"fallback":[{"type":"text","title":"空闲"}]}""",
            ),
        )
        assertIs<Bound.Ref<Boolean>>(node.condition)
        assertEquals(1, node.children.size)
        assertEquals(1, node.fallback.size)
    }

    @Test
    fun `when accepts static boolean condition`() {
        val node = assertIs<WhenNode>(root("""{"type":"when","condition":false,"children":[]}"""))
        assertEquals(Bound.Static(false), node.condition)
    }

    @Test
    fun `parses grid columns and children`() {
        val node = assertIs<GridNode>(
            root("""{"type":"grid","columns":3,"children":[{"type":"text","title":"A"},{"type":"text","title":"B"}]}"""),
        )
        assertEquals(3, node.columns)
        assertEquals(2, node.children.size)
    }

    /** 网格列数越界不在这里报错，交给渲染层收敛到 1..4 */
    @Test
    fun `grid keeps out of range columns for renderer to clamp`() {
        val node = assertIs<GridNode>(root("""{"type":"grid","columns":9,"children":[]}"""))
        assertEquals(9, node.columns)
    }
}
