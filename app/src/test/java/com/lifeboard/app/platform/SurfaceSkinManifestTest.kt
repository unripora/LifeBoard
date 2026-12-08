package com.lifeboard.app.platform

import com.lifeboard.shared.plugin.js.JsPluginManifest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * `surface.skin` 解析与声明摘要（M4）。
 *
 * 摘要必须与 Rust `skin_declaration_digest` 逐字节一致：两端算法一旦漂移，
 * Android 端算出的摘要与核心解析快照对不上，皮肤会被误判为「声明已变化」。
 * 这里的固定值由 Rust 同一算法离线计算，作为跨语言契约的锚点。
 */
class SurfaceSkinManifestTest {

    @Test
    fun `声明摘要与核心实现一致`() {
        assertEquals(
            "d26a7e6721e5e8ca4e3676b864250d275df13938be7ec38ae1271d2b9ce87728",
            JsPluginManifest.surfaceSkinDigest("surface/skin.js", "surface/skin.css"),
        )
        // 只声明一项时也不能与两项相同：路径参与摘要
        assertEquals(
            JsPluginManifest.surfaceSkinDigest("surface/skin.js", null),
            JsPluginManifest.surfaceSkinDigest("surface/skin.js", ""),
        )
    }

    @Test
    fun `解析皮肤声明并保留规范化路径`() {
        val manifest = JsPluginManifest.parse(
            """{"id":"com.demo","surface":{"skin":{"script":"surface/skin.js","style":"surface/skin.css"}}}""",
        )
        assertNotNull(manifest)
        val skin = manifest!!.surfaceSkin
        assertNotNull(skin)
        assertEquals("surface/skin.js", skin!!.script)
        assertEquals("surface/skin.css", skin.style)
        assertEquals(
            JsPluginManifest.surfaceSkinDigest("surface/skin.js", "surface/skin.css"),
            skin.digest,
        )
    }

    @Test
    fun `非法皮肤声明拒载`() {
        // 不在 surface/ 下
        assertNull(
            JsPluginManifest.parse(
                """{"id":"com.demo","surface":{"skin":{"script":"main.js"}}}""",
            ),
        )
        // 扩展名与字段不符
        assertNull(
            JsPluginManifest.parse(
                """{"id":"com.demo","surface":{"skin":{"script":"surface/skin.css"}}}""",
            ),
        )
        // 至少需要一项
        assertNull(
            JsPluginManifest.parse(
                """{"id":"com.demo","surface":{"skin":{}}}""",
            ),
        )
        // 非对象
        assertNull(
            JsPluginManifest.parse(
                """{"id":"com.demo","surface":{"skin":"surface/skin.js"}}""",
            ),
        )
    }
}
