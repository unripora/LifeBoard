package com.lifeboard.desktop.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.io.ByteArrayOutputStream
import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * 协议层单测（Phase 2.7）。
 *
 * 覆盖：请求/应答、并发乱序、双向 host_request、超时、超长行、非法 JSON、
 * 就绪前排队与溢出、通知点击、shutdown。
 *
 * 这些用例只依赖标准流的读写与一个可替换 handler，不加载数据库或插件运行时。
 */
class CoreProtocolTest {

    @Test
    fun `业务请求返回成功应答`() {
        val h = Harness(handler = { _, _ -> """{"ok":true,"result":{"value":7}}""" })
        h.start()
        h.server.markReady()
        h.send("""{"v":1,"type":"request","id":"r1","method":"app.info","params":null}""")

        val resp = h.awaitLine { it.text("id") == "r1" }
        assertEquals("response", resp.text("type"))
        assertEquals(true, resp["ok"]?.jsonPrimitive?.booleanOrNull)
        h.close()
    }

    @Test
    fun `业务失败原样透传 ok=false 与 error`() {
        val h = Harness(handler = { _, _ -> """{"ok":false,"error":{"code":"E_X","message":"坏了"}}""" })
        h.start()
        h.server.markReady()
        h.send("""{"v":1,"type":"request","id":"r1","method":"x","params":null}""")

        val resp = h.awaitLine { it.text("id") == "r1" }
        assertEquals(false, resp["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("E_X", (resp["error"] as JsonObject).text("code"))
        h.close()
    }

    @Test
    fun `并发请求可乱序完成`() = runBlocking {
        val h = Harness(
            handler = { method, _ ->
                if (method == "slow") {
                    delay(250)
                    """{"ok":true,"result":"slow"}"""
                } else {
                    """{"ok":true,"result":"fast"}"""
                }
            },
        )
        h.start()
        h.server.markReady()
        h.send("""{"v":1,"type":"request","id":"slow","method":"slow","params":null}""")
        h.send("""{"v":1,"type":"request","id":"fast","method":"fast","params":null}""")

        h.awaitLine { it.text("id") == "slow" }
        val order = h.lines().mapNotNull { it.text("id") }
        assertTrue(
            order.indexOf("fast") < order.indexOf("slow"),
            "fast 应先于 slow 完成，实际顺序：$order",
        )
        h.close()
    }

    @Test
    fun `host_request 往返`() = runBlocking {
        val h = Harness()
        h.start()
        h.server.markReady()

        val deferred = async(Dispatchers.Default) { h.server.hostRequest("shell.notify", null) }
        val request = h.awaitLine { it.text("type") == "host_request" }
        val id = assertNotNull(request.text("id"))
        h.send("""{"v":1,"type":"response","id":"$id","ok":true,"result":{"level":"WEAK"}}""")

        val result = deferred.await() as JsonObject
        assertEquals("WEAK", result.text("level"))
        h.close()
    }

    @Test
    fun `host_request 超时抛出 TIMEOUT`() = runBlocking {
        val h = Harness(timeoutMs = 150)
        h.start()
        h.server.markReady()

        val error = assertFailsWith<HostRequestException> {
            h.server.hostRequest("shell.notify", null)
        }
        assertEquals("TIMEOUT", error.code)
        h.close()
    }

    @Test
    fun `超长行触发协议故障并停止`() {
        val h = Harness(maxLineBytes = 32)
        h.start()
        h.server.markReady()
        h.send("""{"v":1,"type":"request","id":"big","params":"${"a".repeat(200)}"}""")

        val fault = h.awaitLine { it.text("op") == "core.fault" }
        assertTrue(fault.text("message")!!.contains("超长"), "应报告超长行")
        h.awaitStopped()
        h.close()
    }

    @Test
    fun `非法 JSON 触发协议故障`() {
        val h = Harness()
        h.start()
        h.server.markReady()
        h.send("这不是 JSON")

        val fault = h.awaitLine { it.text("op") == "core.fault" }
        assertTrue(fault.text("message")!!.contains("非法 JSON"), "应报告非法 JSON")
        h.awaitStopped()
        h.close()
    }

    @Test
    fun `就绪前请求排队，markReady 后放行`() {
        val h = Harness()
        h.start()
        h.send("""{"v":1,"type":"request","id":"early","method":"x","params":null}""")
        Thread.sleep(120)
        assertTrue(h.lines().none { it.text("id") == "early" }, "就绪前不应有应答")

        h.server.markReady()
        h.awaitLine { it.text("id") == "early" }
        h.close()
    }

    @Test
    fun `就绪前队列溢出返回 OVERLOADED`() {
        val h = Harness()
        h.start()
        repeat(CoreProtocol.MAX_QUEUED_REQUESTS + 1) { index ->
            h.send("""{"v":1,"type":"request","id":"q$index","method":"x","params":null}""")
        }
        val overflow = h.awaitLine { (it["error"] as? JsonObject)?.text("code") == "OVERLOADED" }
        assertEquals(false, overflow["ok"]?.jsonPrimitive?.booleanOrNull)
        h.close()
    }

    @Test
    fun `控制消息投递通知点击 payload`() {
        val h = Harness()
        h.start()
        h.server.markReady()
        h.send("""{"v":1,"type":"control","op":"notification.click","payload":"task:42"}""")

        h.awaitCondition { h.clicks.contains("task:42") }
        h.close()
    }

    @Test
    fun `shutdown 控制消息应答并停止`() {
        val h = Harness()
        h.start()
        h.server.markReady()
        h.send("""{"v":1,"type":"control","id":"c1","op":"shutdown"}""")

        val resp = h.awaitLine { it.text("id") == "c1" }
        assertEquals(true, resp["ok"]?.jsonPrimitive?.booleanOrNull)
        h.awaitStopped()
        h.close()
    }

    // ───────────────────────── 测试装配 ─────────────────────────

    private class Harness(
        maxLineBytes: Int = 1 shl 20,
        timeoutMs: Long = 5_000,
        private val handler: CoreRequestHandler = CoreRequestHandler { _, _ ->
            """{"ok":true,"result":null}"""
        },
    ) {
        private val inputPipe = PipedOutputStream()
        private val input = PipedInputStream(inputPipe, 1 shl 22)
        private val output = ByteArrayOutputStream()
        private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        val clicks = CopyOnWriteArrayList<String?>()

        @Volatile
        var stopped = false

        val server: CoreServer = CoreServer(
            reader = LineReader(input, maxLineBytes),
            writer = ProtocolWriter(output),
            handler = handler,
            generation = "test",
            scope = scope,
            onNotificationClick = { clicks.add(it) },
            onStopped = { stopped = true },
            defaultTimeoutMs = timeoutMs,
            dialogTimeoutMs = timeoutMs,
            log = { },
        )

        fun start() = server.start()

        fun send(line: String) {
            synchronized(inputPipe) {
                inputPipe.write((line + "\n").toByteArray(Charsets.UTF_8))
                inputPipe.flush()
            }
        }

        fun lines(): List<JsonObject> = output.toString("UTF-8")
            .split("\n")
            .mapNotNull { if (it.isBlank()) null else parseJsonObject(it) }

        fun awaitLine(
            timeoutMs: Long = 4_000,
            predicate: (JsonObject) -> Boolean,
        ): JsonObject {
            val deadline = System.currentTimeMillis() + timeoutMs
            while (System.currentTimeMillis() < deadline) {
                lines().lastOrNull(predicate)?.let { return it }
                Thread.sleep(10)
            }
            throw AssertionError("未等到期望的协议行，实际输出：\n${output.toString("UTF-8")}")
        }

        fun awaitCondition(timeoutMs: Long = 4_000, condition: () -> Boolean) {
            val deadline = System.currentTimeMillis() + timeoutMs
            while (System.currentTimeMillis() < deadline) {
                if (condition()) return
                Thread.sleep(10)
            }
            throw AssertionError("条件未在超时前成立")
        }

        fun awaitStopped() = awaitCondition { stopped }

        fun close() {
            runCatching { server.stop() }
            runCatching { inputPipe.close() }
            runCatching { input.close() }
            runCatching { scope.cancel() }
        }
    }

    private fun JsonObject.text(key: String): String? =
        (this[key] as? kotlinx.serialization.json.JsonPrimitive)?.contentOrNull
}
