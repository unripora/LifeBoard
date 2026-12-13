package com.lifeboard.shared.plugin.js

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

/**
 * manifest 的 `surface.effects` / `surface.chrome` 解析（M8）。
 *
 * 与 Rust `parse_surface_effects` / `parse_surface_chrome` 同一口径：
 * 非法值让整包加载失败，两个按钮不能同时隐藏。
 */
class JsPluginManifestSurfaceTest {

    @Test
    fun 解析效果与控件位置() {
        val manifest = JsPluginManifest.parse(
            """
            {
              "id": "com.example.surface",
              "surface": {
                "effects": { "blur": 8, "radius": 16, "accent": "#4F8CFF" },
                "chrome": { "collapse": "top-left", "close": "hidden" }
              }
            }
            """.trimIndent(),
        )
        assertNotNull(manifest)
        assertEquals(JsSurfaceEffects(8, 16, "#4f8cff"), manifest.surfaceEffects)
        assertEquals(JsSurfaceChrome("top-left", "hidden"), manifest.surfaceChrome)
    }

    @Test
    fun 未声明时为空() {
        val manifest = JsPluginManifest.parse("""{"id":"com.example.plain"}""")
        assertNotNull(manifest)
        assertNull(manifest.surfaceEffects)
        assertNull(manifest.surfaceChrome)
    }

    @Test
    fun 非法效果拒载() {
        for (json in listOf(
            """{"id":"p","surface":{"effects":{"blur":25}}}""",
            """{"id":"p","surface":{"effects":{"radius":-1}}}""",
            """{"id":"p","surface":{"effects":{"accent":"#fff"}}}""",
            """{"id":"p","surface":{"effects":[]}}""",
        )) {
            assertNull(JsPluginManifest.parse(json), json)
        }
    }

    @Test
    fun 非法控件位置拒载() {
        for (json in listOf(
            """{"id":"p","surface":{"chrome":{"collapse":"middle"}}}""",
            """{"id":"p","surface":{"chrome":{"collapse":"hidden","close":"hidden"}}}""",
            """{"id":"p","surface":{"chrome":[]}}""",
        )) {
            assertNull(JsPluginManifest.parse(json), json)
        }
    }

    @Test
    fun `外部网页地址可命中 manifest 白名单`() {
        // 公网地址命中 httpAllowlist：放行并规范化
        val declared = JsPluginManifest.parse(
            """{"id":"linuxdo","httpAllowlist":["linux.do"],"web":{"external":"https://linux.do"}}""",
        )
        assertNotNull(declared)
        assertEquals("https://linux.do/", declared.webExternal)

        // 未声明白名单的公网地址仍然拒载
        assertNull(JsPluginManifest.parse("""{"id":"linuxdo","web":{"external":"https://linux.do"}}"""))

        // 私网地址不受白名单影响
        val local = JsPluginManifest.parse(
            """{"id":"demo","web":{"external":"http://127.0.0.1:3000"}}""",
        )
        assertNotNull(local)
        assertEquals("http://127.0.0.1:3000/", local.webExternal)
    }
}
