package com.lifeboard.server.source

import com.lifeboard.plugin.api.MetricBucket
import com.lifeboard.plugin.api.SourceRef
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 采集源身份必须是 `(sourceKey, instanceId)`。
 *
 * 只按 sourceKey 去重正是「安卓加第二个账号后永远不采集」的根因，
 * 这里把这个约束钉住，避免后续重构又改回去。
 */
class SourceProviderRegistryTest {

    private fun pluginRef(instanceId: String) = SourceRef.Plugin(
        pluginId = "demo",
        metricKey = "steps",
        displayName = "示例·步数",
        bucket = MetricBucket.COUNT,
        instanceId = instanceId,
    )

    private fun provider(instanceId: String) =
        SourceProviderRegistry.Provider(pluginRef(instanceId)) { error("本用例不创建数据源") }

    @Test
    fun `同插件不同账号的身份互不相同`() {
        val def = provider("")
        val second = provider("inst_0123456789ab")

        assertEquals("PLUGIN_demo:steps#", def.identity)
        assertEquals("PLUGIN_demo:steps#inst_0123456789ab", second.identity)
        assertTrue(def.identity != second.identity)
    }

    @Test
    fun `matches 同时比较 sourceKey 与实例`() {
        val second = provider("inst_0123456789ab")

        assertTrue(second.matches(pluginRef("inst_0123456789ab")))
        // 同 sourceKey 的默认账号不能被第二个账号的注册项认领
        assertFalse(second.matches(pluginRef("")))
    }
}
