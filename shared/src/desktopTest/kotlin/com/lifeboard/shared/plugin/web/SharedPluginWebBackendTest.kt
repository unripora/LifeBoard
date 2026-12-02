package com.lifeboard.shared.plugin.web

import com.lifeboard.shared.platform.PluginSummary
import com.lifeboard.shared.platform.PluginWebFetchRequest
import com.lifeboard.shared.plugin.js.JsPluginManifest
import com.lifeboard.shared.service.FakePluginHost
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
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

    @Test
    fun `白名单条目规则与 Rust normalize_allowlist_entry 对齐`() {
        // 合法写法：裸域、子域通配、大小写与首尾空白被规范化
        assertEquals("example.com", JsPluginManifest.normalizeAllowlistEntry(" Example.COM "))
        assertEquals("*.example.com", JsPluginManifest.normalizeAllowlistEntry("*.example.com"))
        assertEquals("localhost", JsPluginManifest.normalizeAllowlistEntry("localhost"))
        // Rust 拒绝而旧 Kotlin 放行的写法
        listOf(
            ".example.com",
            "example.com.",
            "*..example.com",
            "*.example.com.",
            "example.com\\evil",
            "exa\tmple.com",
            "*.",
            "",
            "example.com:8080",
            "example.com/path",
        ).forEach { raw ->
            assertNull(JsPluginManifest.normalizeAllowlistEntry(raw), "应拒绝：\"$raw\"")
        }
    }

    // ───────── 重定向逐跳校验（SSRF） ─────────

    private fun backendFor(allowlist: List<String>): SharedPluginWebBackend {
        val manifest = """
            {"id":"com.demo.web","apiVersion":5,"entry":"main.js",
             "httpAllowlist":[${allowlist.joinToString(",") { "\"$it\"" }}]}
        """.trimIndent()
        val summary = PluginSummary(
            pluginId = "com.demo.web",
            displayName = "演示",
            packageName = "com.demo.web",
            versionName = "1.0.0",
            archiveName = "demo.jsplugin",
            metricCount = 0,
            trusted = true,
            signatureHashes = emptyList(),
            needsLogin = false,
        )
        return SharedPluginWebBackend(
            plugins = FakePluginHost(installed = listOf(summary)),
            fileSystem = object : com.lifeboard.shared.plugin.fs.PluginFileSystem by FakeFileSystem() {
                override fun readArchive(archiveName: String): Map<String, ByteArray> =
                    mapOf(JsPluginManifest.MANIFEST_NAME to manifest.toByteArray())
            },
        )
    }

    @Test
    fun `重定向到白名单外的主机被拦截`() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            // 首跳走 localhost（在白名单），302 指到 127.0.0.1（不在白名单，模拟内网地址）
            server.enqueue(
                MockResponse().setResponseCode(302)
                    .setHeader("Location", "http://127.0.0.1:${server.port}/secret"),
            )
            server.enqueue(MockResponse().setBody("内网数据"))
            val backend = backendFor(listOf("localhost"))

            val result = backend.fetch(
                "com.demo.web",
                PluginWebFetchRequest(url = "http://localhost:${server.port}/start"),
            )

            assertFalse(result.ok)
            assertContains(result.error.orEmpty(), "白名单")
            assertEquals(1, server.requestCount, "白名单外的那一跳不应发出")
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `白名单内的重定向照常跟随`() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/next"))
            server.enqueue(MockResponse().setBody("ok-body"))
            val backend = backendFor(listOf("localhost"))

            val result = backend.fetch(
                "com.demo.web",
                PluginWebFetchRequest(url = "http://localhost:${server.port}/start"),
            )

            assertTrue(result.ok, result.error)
            assertEquals(200, result.status)
            assertEquals("ok-body", result.body)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `清数据期间返回的旧请求不能恢复旧 Cookie`() = runBlocking {
        val server = MockWebServer()
        val requestStarted = CountDownLatch(1)
        val releaseResponse = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/old") {
                    requestStarted.countDown()
                    check(releaseResponse.await(5, TimeUnit.SECONDS)) { "旧请求未被释放" }
                    return MockResponse().setHeader("Set-Cookie", "sid=stale; Path=/")
                }
                return MockResponse()
            }
        }
        server.start()
        try {
            val backend = backendFor(listOf("localhost"))
            val baseUrl = "http://localhost:${server.port}"
            val oldRequest = async(Dispatchers.IO) {
                backend.fetch("com.demo.web", PluginWebFetchRequest(url = "$baseUrl/old"))
            }
            assertTrue(withContext(Dispatchers.IO) { requestStarted.await(5, TimeUnit.SECONDS) })

            backend.clearPlugin("com.demo.web")
            releaseResponse.countDown()
            assertTrue(oldRequest.await().ok)
            assertTrue(backend.fetch("com.demo.web", PluginWebFetchRequest(url = "$baseUrl/new")).ok)

            assertNotNull(server.takeRequest(5, TimeUnit.SECONDS))
            val freshRequest = assertNotNull(server.takeRequest(5, TimeUnit.SECONDS))
            assertNull(freshRequest.getHeader("Cookie"), "清数据前的在途请求不能恢复旧登录态")
        } finally {
            releaseResponse.countDown()
            server.shutdown()
        }
    }

    @Test
    fun `clearPlugin 后不再带旧 Cookie`() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            server.enqueue(MockResponse().setHeader("Set-Cookie", "sid=abc; Path=/"))
            server.enqueue(MockResponse())
            server.enqueue(MockResponse())
            val backend = backendFor(listOf("localhost"))
            val url = "http://localhost:${server.port}/"

            backend.fetch("com.demo.web", PluginWebFetchRequest(url = url))
            backend.fetch("com.demo.web", PluginWebFetchRequest(url = url))
            backend.clearPlugin("com.demo.web")
            backend.fetch("com.demo.web", PluginWebFetchRequest(url = url))

            server.takeRequest()
            assertEquals("sid=abc", server.takeRequest().getHeader("Cookie"))
            assertNull(server.takeRequest().getHeader("Cookie"), "清数据后不应再带登录 Cookie")
        } finally {
            server.shutdown()
        }
    }
}
