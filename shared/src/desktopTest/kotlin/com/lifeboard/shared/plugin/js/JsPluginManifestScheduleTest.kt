package com.lifeboard.shared.plugin.js

import com.lifeboard.shared.plugin.PluginScheduleInfo
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * manifest 的 `schedule` 解析（插件后台采集周期）。
 *
 * 与 Rust `parse_schedule` 同一口径：周期收敛到 15–10080 分钟，非法值拒载。
 */
class JsPluginManifestScheduleTest {

    @Test
    fun 解析周期与网络约束() {
        val manifest = JsPluginManifest.parse(
            """{"id":"p","schedule":{"intervalMinutes":60,"requiresNetwork":false}}""",
        )
        assertNotNull(manifest)
        assertEquals(JsPluginSchedule(60, false), manifest.schedule)
        assertEquals(PluginScheduleInfo(60, false), manifest.toPackageInfo("").schedule)
    }

    @Test
    fun 缺省网络约束为真() {
        val manifest = JsPluginManifest.parse("""{"id":"p","schedule":{"intervalMinutes":15}}""")
        assertNotNull(manifest)
        assertEquals(JsPluginSchedule(15, true), manifest.schedule)
    }

    @Test
    fun 未声明时为空() {
        val manifest = JsPluginManifest.parse("""{"id":"p"}""")
        assertNotNull(manifest)
        assertNull(manifest.schedule)
        assertNull(manifest.toPackageInfo("").schedule)
    }

    @Test
    fun 越界或类型错误拒载() {
        for (json in listOf(
            """{"id":"p","schedule":{"intervalMinutes":14}}""",
            """{"id":"p","schedule":{"intervalMinutes":10081}}""",
            """{"id":"p","schedule":{}}""",
            """{"id":"p","schedule":[]}""",
        )) {
            assertNull(JsPluginManifest.parse(json), json)
        }
        // 显式 null 等同未声明
        assertTrue(JsPluginManifest.parse("""{"id":"p","schedule":null}""") != null)
    }
}
