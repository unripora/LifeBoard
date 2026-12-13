package com.lifeboard.shared.plugin.js

import com.lifeboard.shared.plugin.json.PluginJsonArray
import com.lifeboard.shared.plugin.json.PluginJsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * `ctx.surface.read` 的三道宿主门（阶段 4.4）。
 *
 * 这里不拉运行时、不碰真实容器，只验证桥接层的约定：
 * 未声明必须拒绝、失败必须抛错（Promise reject）、成功只下发 `data` 数组，
 * 且插件 id 与规格原样交给平台实现（容器归属由平台校验）。
 */
class SurfaceReadBridgeTest {

    private fun bridge(
        declared: Boolean,
        provider: (suspend (String, String) -> String)?,
    ): JsPluginContextBridge = JsPluginContextBridge(
        contextProvider = { error("本用例不访问插件上下文") },
        pluginIdProvider = { "demo.plugin" },
        surfaceReadProvider = provider,
        surfaceReadDeclared = declared,
    )

    private val spec = """[{"selector":".topic","limit":5,"fields":{"title":{"selector":"a"}}}]"""

    @Test
    fun `未声明 requires 一律拒绝`() {
        val result = bridge(declared = false) { _, _ -> error("不该被调用") }
            .invoke("ctx.surface.read", spec)
        assertTrue(result.startsWith("<error:"), "应返回错误，实际：$result")
        assertTrue(
            result.contains(HostCapabilities.CTX_SURFACE_READ),
            "错误里要指出缺少哪项声明：$result",
        )
    }

    @Test
    fun `平台没有通道时报错而不是返回空数组`() {
        val result = bridge(declared = true, provider = null)
            .invoke("ctx.surface.read", spec)
        assertTrue(result.startsWith("<error:"), "应返回错误，实际：$result")
        assertTrue(result.contains("不支持"), "错误要说明平台不支持：$result")
    }

    @Test
    fun `成功只下发 data 数组`() {
        var seenPluginId = ""
        var seenSpec = ""
        val result = bridge(declared = true) { pluginId, specJson ->
            seenPluginId = pluginId
            seenSpec = specJson
            """{"ok":true,"data":[{"title":"话题 A"}]}"""
        }.invoke("ctx.surface.read", spec)

        assertEquals("demo.plugin", seenPluginId)
        val received = PluginJsonObject(seenSpec)
        assertEquals(".topic", received.optString("selector"))

        val rows = PluginJsonArray(result)
        assertEquals(1, rows.length(), "应只返回 data 数组：$result")
        assertEquals("话题 A", rows.optJSONObject(0)?.optString("title"))
    }

    @Test
    fun `平台失败转成可读异常`() {
        val result = bridge(declared = true) { _, _ ->
            """{"ok":false,"code":"READ_UNAVAILABLE","error":"没有可读取的沉浸页"}"""
        }.invoke("ctx.surface.read", spec)

        assertTrue(result.startsWith("<error:"), "应返回错误，实际：$result")
        assertTrue(result.contains("没有可读取的沉浸页"), "应带上平台给的原因：$result")
    }

    @Test
    fun `缺少规格对象时直接拒绝`() {
        val result = bridge(declared = true) { _, _ -> error("不该被调用") }
            .invoke("ctx.surface.read", "[]")
        assertTrue(result.startsWith("<error:"), "应返回错误，实际：$result")
        assertTrue(result.contains("规格"), "错误要说明缺规格：$result")
    }

    @Test
    fun `函数名登记在上下文组`() {
        assertTrue("ctx.surface.read" in JsHostFunctions.CONTEXT)
        assertEquals("CONTEXT", JsHostFunctions.groupOf("ctx.surface.read"))
        assertTrue(HostCapabilities.CTX_SURFACE_READ in HostCapabilities.ALL)
    }
}
