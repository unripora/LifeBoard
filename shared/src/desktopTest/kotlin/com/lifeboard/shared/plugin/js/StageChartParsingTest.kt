package com.lifeboard.shared.plugin.js

import com.lifeboard.plugin.api.ChartNode
import com.lifeboard.plugin.api.StageChartSpec
import com.lifeboard.plugin.api.StageSegment
import com.lifeboard.shared.bridge.PluginNodeJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

/**
 * `stage` 构成条（mihealth 睡眠分期）：解析与编码。
 *
 * 编码结果要与 Rust 运行时直接透传给 Web 的结构一致：`spec.kind/stages/totalText`，
 * 段字段为 `label` + `minutes`（见 web/src/plugin-node/PluginChart.tsx）。
 */
class StageChartParsingTest {

    private val json = """
        {"type":"chart","title":"睡眠分期构成",
         "chart":{"kind":"stage",
                  "stages":[{"label":"深睡","minutes":95},{"label":"浅睡","minutes":240.5},{"label":"清醒","minutes":0}],
                  "totalText":"总计 5 小时 35 分"}}
    """.trimIndent()

    @Test
    fun `stage 解析成 StageChartSpec 而不是 UnsupportedNode`() {
        val node = JsUiNodeParser.parse(json).root as ChartNode
        val spec = node.chart as StageChartSpec
        assertEquals(
            listOf(StageSegment("深睡", 95.0), StageSegment("浅睡", 240.5), StageSegment("清醒", 0.0)),
            spec.stages,
        )
        assertEquals("总计 5 小时 35 分", spec.totalText)
    }

    @Test
    fun `缺 totalText 时为 null`() {
        val node = JsUiNodeParser.parse(
            """{"type":"chart","chart":{"kind":"stage","stages":[{"label":"深睡","minutes":60}]}}""",
        ).root as ChartNode
        assertNull((node.chart as StageChartSpec).totalText)
    }

    @Test
    fun `stage 编码字段与插件契约一致`() {
        val root = JsUiNodeParser.parse(json).root!!
        val out = PluginNodeJson.encode(root)!!.jsonObject

        assertEquals("chart", out.string("type"))
        val spec = out["spec"]!!.jsonObject
        assertEquals("stage", spec.string("kind"))
        assertEquals("总计 5 小时 35 分", spec.string("totalText"))
        val stages = spec["stages"]!!.jsonArray.map { it.jsonObject }
        assertEquals(listOf("深睡", "浅睡", "清醒"), stages.map { it.string("label") })
        assertEquals(listOf(95.0, 240.5, 0.0), stages.map { it["minutes"]!!.jsonPrimitive.doubleOrNull })
    }

    @Test
    fun `缺 totalText 时编码省略该字段，交给 Web 自动生成总计`() {
        val root = JsUiNodeParser.parse(
            """{"type":"chart","chart":{"kind":"stage","stages":[{"label":"深睡","minutes":60}]}}""",
        ).root!!
        val spec = PluginNodeJson.encode(root)!!.jsonObject["spec"]!!.jsonObject
        assertFalse("totalText" in spec)
    }

    private fun JsonObject.string(key: String): String = (this[key] as? JsonPrimitive)?.content ?: ""
}
