package com.lifeboard.shared.proxy

import com.lifeboard.shared.platform.PluginWebFetchRequest
import com.lifeboard.shared.platform.PluginWebFetchResult
import kotlinx.coroutines.runBlocking
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * 本地代理端口（M7b）的行为测试。
 *
 * 用真实的本机 socket 发请求，而不是只测纯函数：端口、CORS、状态码与
 * 「白名单先于转发」这些保证都在 HTTP 层，绕开它就等于没测。
 */
class PluginProxyServerTest {

    private fun tempFile(): File {
        val dir = Files.createTempDirectory("lifeboard-proxy-test").toFile()
        dir.deleteOnExit()
        return File(dir, ".proxy.json").apply { deleteOnExit() }
    }

    private class FakeBackend(
        private val store: PluginProxyStore,
        private val manifest: MutableMap<String, List<String>> = mutableMapOf(
            "demo" to listOf("example.com"),
        ),
    ) : ProxyFetchBackend {

        var fetchCalls = 0
        var lastRequest: PluginWebFetchRequest? = null
        var result = PluginWebFetchResult(
            ok = true,
            status = 200,
            headers = mapOf("content-type" to "application/json"),
            body = """{"hello":1}""",
        )

        override suspend fun manifestAllowlist(pluginId: String): List<String>? = manifest[pluginId]

        override suspend fun effectiveAllowlist(pluginId: String): List<String>? =
            store.allowlistOverride(pluginId) ?: manifest[pluginId]

        override suspend fun fetch(
            pluginId: String,
            request: PluginWebFetchRequest,
            instanceId: String,
        ): PluginWebFetchResult {
            fetchCalls += 1
            lastRequest = request
            return result
        }
    }

    private fun started(store: PluginProxyStore, backend: FakeBackend): PluginProxyServer {
        val server = PluginProxyServer(backend, store)
        val status = server.configure(
            PluginProxyConfigureRequest(enabled = true, host = "127.0.0.1", port = 0),
        )
        assertTrue(status.running, status.message ?: "代理未启动")
        assertTrue(status.actualPort > 0)
        return server
    }

    private data class HttpResult(val status: Int, val body: String)

    private fun request(
        port: Int,
        method: String,
        path: String,
        body: String? = null,
        headers: Map<String, String> = emptyMap(),
    ): HttpResult {
        val connection = URL("http://127.0.0.1:$port$path").openConnection() as HttpURLConnection
        connection.requestMethod = method
        headers.forEach { (key, value) -> connection.setRequestProperty(key, value) }
        if (body != null) {
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
        }
        val status = connection.responseCode
        val stream = if (status >= 400) connection.errorStream else connection.inputStream
        val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
        connection.disconnect()
        return HttpResult(status, text)
    }

    private fun fetchBody(url: String, method: String? = null): String {
        val methodPart = if (method != null) ",\"method\":\"$method\"" else ""
        return "{\"url\":\"$url\"$methodPart}"
    }

    @Test
    fun `health 不需要 token`() {
        val store = PluginProxyStore(tempFile())
        val backend = FakeBackend(store)
        val server = started(store, backend)
        try {
            val result = request(server.status().actualPort, "GET", "/health")
            assertEquals(200, result.status)
            assertContains(result.body, "\"ok\":true")
        } finally {
            server.stop()
        }
    }

    @Test
    fun `无 token 与错误 token 都是 401 并留下审计`() {
        val store = PluginProxyStore(tempFile())
        val backend = FakeBackend(store)
        val server = started(store, backend)
        try {
            val port = server.status().actualPort
            val noToken = request(port, "POST", "/fetch", fetchBody("https://example.com/a"))
            val badToken = request(
                port,
                "POST",
                "/fetch",
                fetchBody("https://example.com/a"),
                mapOf("X-Plugin-Token" to "bad"),
            )

            assertEquals(401, noToken.status)
            assertEquals(401, badToken.status)
            assertEquals(0, backend.fetchCalls)
            val audits = server.audits(10)
            assertEquals(2, audits.size)
            assertTrue(audits.all { it.status == 401 })
        } finally {
            server.stop()
        }
    }

    @Test
    fun `非白名单域名 403 且不触发转发`() {
        val store = PluginProxyStore(tempFile())
        val backend = FakeBackend(store)
        val server = started(store, backend)
        try {
            val token = store.tokenFor("demo")
            val result = request(
                server.status().actualPort,
                "POST",
                "/fetch",
                fetchBody("https://evil.test/a"),
                mapOf("X-Plugin-Token" to token),
            )

            assertEquals(403, result.status)
            assertContains(result.body, "域名不在白名单")
            assertEquals(0, backend.fetchCalls)
        } finally {
            server.stop()
        }
    }

    @Test
    fun `白名单命中后转发并透传结果`() {
        val store = PluginProxyStore(tempFile())
        val backend = FakeBackend(store)
        val server = started(store, backend)
        try {
            val token = store.tokenFor("demo")
            val result = request(
                server.status().actualPort,
                "POST",
                "/fetch",
                """{"url":"https://example.com/a","method":"post","headers":{"x-a":"1"},"body":"hi"}""",
                mapOf("X-Plugin-Token" to token),
            )

            assertEquals(200, result.status)
            assertContains(result.body, "\"ok\":true")
            assertContains(result.body, "hello")
            assertEquals(1, backend.fetchCalls)
            assertEquals("POST", backend.lastRequest?.method)
            assertEquals(mapOf("x-a" to "1"), backend.lastRequest?.headers)
            assertEquals("hi", backend.lastRequest?.body)
        } finally {
            server.stop()
        }
    }

    @Test
    fun `未知路径 404 与 GET fetch 405`() {
        val store = PluginProxyStore(tempFile())
        val backend = FakeBackend(store)
        val server = started(store, backend)
        try {
            val port = server.status().actualPort
            assertEquals(404, request(port, "GET", "/nope").status)
            assertEquals(405, request(port, "GET", "/fetch").status)
        } finally {
            server.stop()
        }
    }

    @Test
    fun `请求体超过上限返回 413`() {
        val store = PluginProxyStore(tempFile())
        val backend = FakeBackend(store)
        val server = started(store, backend)
        try {
            val big = """{"url":"https://example.com/a","pad":"${"x".repeat(1024 * 1024 + 16)}"}"""
            val result = request(server.status().actualPort, "POST", "/fetch", big)
            assertEquals(413, result.status)
        } finally {
            server.stop()
        }
    }

    @Test
    fun `绑定 0_0_0_0 未确认时不启动`() {
        val store = PluginProxyStore(tempFile())
        val backend = FakeBackend(store)
        val server = PluginProxyServer(backend, store)
        try {
            val status = server.configure(
                PluginProxyConfigureRequest(enabled = true, host = "0.0.0.0", remoteConfirmed = false),
            )

            assertFalse(status.running)
            assertTrue(status.requiresConfirmation)
            assertNotNull(status.message)
            // 配置没有被写进持久化文件
            assertEquals("127.0.0.1", store.config().host)
        } finally {
            server.stop()
        }
    }

    @Test
    fun `审计环形最多 500 条且新的在前`() {
        val store = PluginProxyStore(tempFile())
        repeat(PluginProxyStore.MAX_AUDIT + 1) { index ->
            store.record(
                ProxyAuditEntry(
                    time = index.toLong(),
                    pluginId = "demo",
                    method = "GET",
                    url = "https://example.com/$index",
                    status = 200,
                    ok = true,
                    error = null,
                ),
            )
        }

        val audits = store.records(1_000)
        assertEquals(PluginProxyStore.MAX_AUDIT, audits.size)
        assertEquals(PluginProxyStore.MAX_AUDIT.toLong(), audits.first().time)
    }

    @Test
    fun `token 持久化且可以轮换`() {
        val file = tempFile()
        val first = PluginProxyStore(file).tokenFor("demo")
        val second = PluginProxyStore(file).tokenFor("demo")
        assertEquals(first, second)

        val store = PluginProxyStore(file)
        val rotated = store.tokenFor("demo", rotate = true)
        assertNotEquals(first, rotated)
        assertEquals("demo", store.pluginIdForToken(rotated))
        assertNull(store.pluginIdForToken(first))
    }

    @Test
    fun `白名单覆盖后代理判定同步并可恢复默认`() = runBlocking {
        val store = PluginProxyStore(tempFile())
        val backend = FakeBackend(store)
        val server = started(store, backend)
        try {
            val token = store.tokenFor("demo")
            val port = server.status().actualPort

            val next = server.setAllowlist("demo", listOf("allowed.test"), reset = false)
            assertTrue(next.overridden)
            assertEquals(listOf("allowed.test"), next.effective)

            val blocked = request(
                port,
                "POST",
                "/fetch",
                fetchBody("https://example.com/a"),
                mapOf("X-Plugin-Token" to token),
            )
            assertEquals(403, blocked.status)
            assertEquals(0, backend.fetchCalls)

            val allowed = request(
                port,
                "POST",
                "/fetch",
                fetchBody("https://allowed.test/a"),
                mapOf("X-Plugin-Token" to token),
            )
            assertEquals(200, allowed.status)
            assertEquals(1, backend.fetchCalls)

            val restored = server.setAllowlist("demo", emptyList(), reset = true)
            assertFalse(restored.overridden)
            assertEquals(listOf("example.com"), restored.effective)
        } finally {
            server.stop()
        }
    }

    @Test
    fun `来源 IP 白名单只对 0_0_0_0 生效`() {
        assertTrue(PluginProxyServer.isIpAllowed("10.0.0.2", "127.0.0.1", listOf("10.0.0.5")))
        assertTrue(PluginProxyServer.isIpAllowed("10.0.0.2", "0.0.0.0", emptyList()))
        assertTrue(PluginProxyServer.isIpAllowed("10.0.0.2", "0.0.0.0", listOf("10.0.0.2")))
        assertFalse(PluginProxyServer.isIpAllowed("10.0.0.3", "0.0.0.0", listOf("10.0.0.2")))
    }
}
