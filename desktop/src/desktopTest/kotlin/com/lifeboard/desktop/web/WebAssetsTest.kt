package com.lifeboard.desktop.web

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * `WebAssets` 的纯逻辑测试（M2）。
 *
 * 这些规则错了不会崩溃，只会表现成「页面白屏」「中文乱码」「模块脚本 404」，
 * 排查成本远高于在这里钉一遍。
 */
class WebAssetsTest {

    @Test
    fun `根路径与空路径都落到 index html`() {
        assertEquals("/index.html", WebAssets.normalizePath("lifeboard://app"))
        assertEquals("/index.html", WebAssets.normalizePath("lifeboard://app/"))
        assertEquals("/index.html", WebAssets.normalizePath("lifeboard://app/index.html"))
    }

    @Test
    fun `子路径原样保留`() {
        assertEquals(
            "/assets/index-Bx3q.js",
            WebAssets.normalizePath("lifeboard://app/assets/index-Bx3q.js"),
        )
    }

    @Test
    fun `查询串与 hash 一律丢弃`() {
        assertEquals(
            "/index.html",
            WebAssets.normalizePath("lifeboard://app/?debug=1#/panel/builtin_panel"),
        )
        assertEquals(
            "/assets/app.css",
            WebAssets.normalizePath("lifeboard://app/assets/app.css?v=2#x"),
        )
    }

    @Test
    fun `常见扩展名映射到正确 MIME 且带字符集`() {
        assertEquals("text/html; charset=utf-8", WebAssets.mimeType("/index.html"))
        assertEquals("text/javascript; charset=utf-8", WebAssets.mimeType("/assets/a.js"))
        assertEquals("text/css; charset=utf-8", WebAssets.mimeType("/assets/a.css"))
        assertEquals("image/svg+xml", WebAssets.mimeType("/assets/logo.svg"))
        assertEquals("application/wasm", WebAssets.mimeType("/assets/a.wasm"))
        // 大写扩展名不应落到 octet-stream
        assertEquals("image/png", WebAssets.mimeType("/assets/A.PNG"))
    }

    @Test
    fun `未知扩展名回落到二进制流`() {
        assertEquals("application/octet-stream", WebAssets.mimeType("/assets/data.bin"))
        assertEquals("application/octet-stream", WebAssets.mimeType("/assets/noext"))
    }

    @Test
    fun `路径穿越被拒绝`() {
        assertNull(WebAssets.open("/../secret.txt"))
        assertNull(WebAssets.open("/assets/../../secret.txt"))
    }
}
