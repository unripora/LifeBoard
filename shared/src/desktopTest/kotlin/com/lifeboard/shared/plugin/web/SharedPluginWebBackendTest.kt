package com.lifeboard.shared.plugin.web

import com.lifeboard.shared.plugin.js.JsPluginManifest
import com.lifeboard.shared.service.FakePluginHost
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * M7 的两块纯逻辑：页面资源内联与域名白名单。
 *
 * 不测网络本身——`http.fetch` 的真正出口是 OkHttp，测它需要起服务，
 * 而这里要守住的是「什么算白名单命中」「哪些资源允许内联」这两条边界。
 */
class SharedPluginWebBackendTest {

    private val backend = SharedPluginWebBackend(
        plugins = FakePluginHost(),
        fileSystem = FakeFileSystem(),
    )

    /** 只用于构造；测试不经过文件系统 */
    private class FakeFileSystem : com.lifeboard.shared.plugin.fs.PluginFileSystem {
        override fun pluginsRoot(): String = ""
        override fun listArchives(suffix: String): List<String> = emptyList()
        override fun archiveExists(archiveName: String): Boolean = false
        override fun readArchive(archiveName: String): Map<String, ByteArray> = emptyMap()
        override fun extractArchive(archiveName: String): String = error("测试不读盘")
        override fun writeArchive(archiveName: String, bytes: ByteArray) = error("测试不写包")
        override fun deleteArchive(archiveName: String): Boolean = false
        override fun deleteDir(path: String) = Unit
        override fun pluginDataDir(pluginId: String): String = ""
    }

    @Test
    fun `相对资源被内联`() {
        val html = """
            <html><head>
            <link rel="stylesheet" href="style.css">
            </head><body>
            <img src="badge.svg" alt="badge">
            <script src="app.js"></script>
            </body></html>
        """.trimIndent()
        val files = mapOf(
            "web/index.html" to html.toByteArray(),
            "web/style.css" to "body { color: #123456; }".toByteArray(),
            "web/app.js" to "console.log('demo')".toByteArray(),
            "web/badge.svg" to "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".toByteArray(),
        )

        val out = backend.inlineAssets(html, files)

        assertContains(out, "body { color: #123456; }")
        assertContains(out, "console.log('demo')")
        assertContains(out, "data:image/svg+xml;base64,")
        assertFalse(out.contains("href=\"style.css\""), "样式表应已被内联")
        assertFalse(out.contains("src=\"app.js\""), "脚本应已被内联")
        assertFalse(out.contains("src=\"badge.svg\""), "图片应已换成 data URI")
    }

    @Test
    fun `外链与越界路径不内联`() {
        val html = """
            <html><head>
            <link rel="stylesheet" href="https://cdn.example.com/a.css">
            <link rel="stylesheet" href="../secret.css">
            </head><body></body></html>
        """.trimIndent()
        val files = mapOf(
            "web/index.html" to html.toByteArray(),
            "web/../secret.css" to "should-not-inline".toByteArray(),
        )

        val out = backend.inlineAssets(html, files)

        assertContains(out, "https://cdn.example.com/a.css")
        assertContains(out, "../secret.css")
        assertFalse(out.contains("should-not-inline"))
    }

    @Test
    fun `白名单精确与通配`() {
        assertTrue(SharedPluginWebBackend.isHostAllowed("example.com", listOf("example.com")))
        assertTrue(SharedPluginWebBackend.isHostAllowed("Example.COM", listOf("example.com")))
        assertTrue(SharedPluginWebBackend.isHostAllowed("api.example.com", listOf("*.example.com")))
        // 通配不含裸域本身
        assertFalse(SharedPluginWebBackend.isHostAllowed("example.com", listOf("*.example.com")))
        assertFalse(SharedPluginWebBackend.isHostAllowed("evil-example.com", listOf("example.com")))
        assertFalse(SharedPluginWebBackend.isHostAllowed("example.com.evil.com", listOf("example.com")))
        assertFalse(SharedPluginWebBackend.isHostAllowed("example.com", emptyList()))
    }

    @Test
    fun `manifest 解析并规范化 httpAllowlist`() {
        val json = """
            {
              "id": "com.demo.web",
              "name": "演示",
              "version": "1.0.0",
              "apiVersion": 5,
              "entry": "main.js",
              "lifecycle": "onDemand",
              "httpAllowlist": ["Example.com", "*.Foo.COM", "example.com"]
            }
        """.trimIndent()

        val manifest = JsPluginManifest.parse(json)
        assertNotNull(manifest)
        assertEquals(listOf("example.com", "*.foo.com"), manifest.httpAllowlist)
    }

    @Test
    fun `manifest 拒绝带协议或路径的白名单`() {
        val json = """
            {
              "id": "com.demo.web",
              "apiVersion": 5,
              "entry": "main.js",
              "lifecycle": "onDemand",
              "httpAllowlist": ["https://example.com/path"]
            }
        """.trimIndent()

        assertNull(JsPluginManifest.parse(json))
    }
}
