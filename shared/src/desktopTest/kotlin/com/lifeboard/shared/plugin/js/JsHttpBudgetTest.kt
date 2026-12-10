package com.lifeboard.shared.plugin.js

import com.lifeboard.plugin.api.CredentialSpec
import com.lifeboard.plugin.api.PluginHealth
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.assertTrue

/**
 * 显式 `timeoutMs` 的「完整宿主操作总预算」回归。
 *
 * 旧实现把 timeoutMs 只设成单次尝试的 connect/read/write 超时：
 * 一次重试就能把总耗时翻倍；收到响应头后慢慢吐 body 也不受总预算约束。
 * 这里用真实 QuickJS + MockWebServer 守住三条：
 * 1. 慢 body 计入总预算
 * 2. 重试与退避计入同一个总预算，且只发有限次
 * 3. 重定向的每一跳计入总预算
 */
class JsHttpBudgetTest {

    private lateinit var tempDir: File
    private lateinit var fakeContext: FakePluginContext
    private lateinit var server: MockWebServer
    private var harness: Harness? = null

    @Before
    fun setUp() {
        tempDir = Files.createTempDirectory("js-http-budget").toFile()
        fakeContext = FakePluginContext(
            pluginId = PLUGIN_ID,
            dir = File(tempDir, "data").apply { mkdirs() },
        )
        server = MockWebServer()
    }

    @After
    fun tearDown() {
        harness?.close()
        runCatching { server.shutdown() }
        tempDir.deleteRecursively()
    }

    /** 响应头立刻返回、body 迟迟不来：读取 body 的时间必须算进总预算 */
    @Test
    fun slowBodyIsBoundedByExplicitBudget() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                MockResponse().setBody("ok").setBodyDelay(10, TimeUnit.SECONDS)
        }
        server.start()
        val h = buildHarness(server.url("/slow").toString(), budgetMs = 1_000, retry = false)

        val startedAt = System.currentTimeMillis()
        val health = runBlocking { h.plugin.health(fakeContext) }
        val elapsedMs = System.currentTimeMillis() - startedAt

        assertTrue(elapsedMs < 3_000, "慢 body 必须在总预算附近失败，实际 ${elapsedMs}ms")
        val message = assertDegraded(health)
        assertTrue(message.contains("timeout") || message.contains("超时"), "应归类为 timeout：$message")
        assertTrue(server.requestCount == 1, "只应发出一次请求，实际 ${server.requestCount}")
    }

    /** 重试与退避共用同一个总预算，不能在重试上再领一份 timeoutMs */
    @Test
    fun retryAndBackoffShareTheSameBudget() {
        val attempts = AtomicInteger()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                if (attempts.incrementAndGet() == 1) {
                    MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                } else {
                    MockResponse().setBody("ok").setBodyDelay(10, TimeUnit.SECONDS)
                }
        }
        server.start()
        val h = buildHarness(server.url("/retry").toString(), budgetMs = 2_000, retry = true)

        val startedAt = System.currentTimeMillis()
        val health = runBlocking { h.plugin.health(fakeContext) }
        val elapsedMs = System.currentTimeMillis() - startedAt

        assertTrue(attempts.get() == 2, "最多应只重试一次，实际请求 ${attempts.get()} 次；结果 $health（${elapsedMs}ms）")
        val message = assertDegraded(health)
        assertTrue(
            elapsedMs in 1_500..3_500,
            "重试后的失败应落在原预算附近（约 2s），实际 ${elapsedMs}ms，结果 $message",
        )
        assertTrue(message.contains("timeout") || message.contains("超时"), "应归类为 timeout：$message")
    }

    /** 重定向的每一跳都从同一个总预算里扣 */
    @Test
    fun redirectHopsAreBoundedByExplicitBudget() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                if (request.path?.startsWith("/hop") == true) {
                    MockResponse().setResponseCode(302).setHeader("Location", "/target")
                } else {
                    MockResponse().setBody("ok").setBodyDelay(10, TimeUnit.SECONDS)
                }
        }
        server.start()
        val h = buildHarness(server.url("/hop").toString(), budgetMs = 1_000, retry = false)

        val startedAt = System.currentTimeMillis()
        val health = runBlocking { h.plugin.health(fakeContext) }
        val elapsedMs = System.currentTimeMillis() - startedAt

        assertTrue(elapsedMs < 3_000, "重定向后的慢响应仍受总预算约束，实际 ${elapsedMs}ms")
        assertTrue(server.requestCount == 2, "应走完一跳重定向，实际 ${server.requestCount} 次请求")
        assertDegraded(health)
    }

    private fun assertDegraded(health: PluginHealth): String {
        assertTrue(health is PluginHealth.Degraded, "预期返回 degraded，实际 $health")
        return (health as PluginHealth.Degraded).message
    }

    private fun buildHarness(url: String, budgetMs: Int, retry: Boolean): Harness {
        val runtime = JsPluginRuntime.create(PLUGIN_ID)
        val contextRef = arrayOfNulls<JsPluginContextBridge>(1)
        val httpRef = arrayOfNulls<JsHttpBridge>(1)
        val tokenSeq = AtomicLong(0)
        val mainJs = """
            export async function health() {
                const started = Date.now()
                try {
                    await ctx.http.get(${jsQuote(url)}, { timeoutMs: $budgetMs, retry: $retry })
                    return { status: 'healthy', message: String(Date.now() - started) }
                } catch (e) {
                    return {
                        status: 'degraded',
                        message: (ctx.http.lastError() || '') + '|' + String(e && e.message ? e.message : e) + '|' + String(Date.now() - started)
                    }
                }
            }
        """.trimIndent()

        val started = runtime.start(
            modules = mapOf("main.js" to mainJs),
            entry = "main.js",
        ) { _ ->
            val bridge = JsPluginContextBridge(
                contextProvider = { fakeContext },
                pluginIdProvider = { PLUGIN_ID },
            )
            val http = JsHttpBridge(
                runtime = runtime,
                tokenProvider = { "http-budget#${tokenSeq.incrementAndGet()}" },
            )
            contextRef[0] = bridge
            httpRef[0] = http
            CompositeHostDispatcher(
                listOf(
                    bridge.functionNames() to bridge,
                    http.functionNames() to http,
                ),
            )
        }
        check(started.isSuccess) { "插件启动失败：${started.exceptionOrNull()?.message}" }

        val plugin = JsSourcePlugin(
            id = PLUGIN_ID,
            displayName = "HTTP 预算测试",
            credentialSpec = CredentialSpec.NONE,
            metrics = emptyList(),
            runtime = runtime,
            entryModule = "main.js",
            contextBridge = contextRef[0]!!,
            bindContext = { },
        )
        return Harness(plugin, runtime, httpRef[0]!!).also { harness = it }
    }

    private fun jsQuote(text: String): String =
        "'" + text.replace("\\", "\\\\").replace("'", "\\'") + "'"

    private class Harness(
        val plugin: JsSourcePlugin,
        private val runtime: JsPluginRuntime,
        private val http: JsHttpBridge,
    ) : AutoCloseable {
        override fun close() {
            http.cancelAll()
            runtime.close()
        }
    }

    private companion object {
        const val PLUGIN_ID = "http-budget-test"
    }
}
