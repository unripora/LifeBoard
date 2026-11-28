package com.lifeboard.shared.plugin.js

import com.lifeboard.shared.plugin.json.PluginJsonObject
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * [JsLiveBridge] 的端到端测试。
 *
 * 跑在真实 QuickJS 运行时与真实 WS 服务端（MockWebServer）之间，覆盖：
 * 事件流、断线自动重连、暂停/恢复只保留最新、主动关闭、租约释放、上限与参数校验。
 *
 * 与 [JsWebSocketBridgeTest] 同样的理由：桥的风险主要在跨线程回灌与重连调度，
 * 静态看代码看不出来，断言必须从「事件真的到了插件侧」出发。
 */
class JsLiveBridgeTest {

    private val server = MockWebServer()
    private val runtime = JsPluginRuntime.create("test-live")
    private val seq = AtomicInteger(0)
    private var runtimeStarted = false
    private lateinit var bridge: JsLiveBridge

    @BeforeTest
    fun setUp() {
        server.start()
        bridge = switchBridge()
    }

    @AfterTest
    fun tearDown() {
        runCatching { bridge.closeAll() }
        runCatching { runtime.close() }
        runCatching { server.shutdown() }
    }

    /**
     * 换一个测试桥并把它挂到已经启动的运行时上。
     *
     * 不重复 `runtime.start`：那会创建第二个 QuickJS 上下文并留下旧实例。
     * 同一组函数名重新注册会替换旧 dispatcher，正好满足用例切换配置的需要。
     */
    private fun switchBridge(
        initialDelayMs: Long = 1_000,
        maxDelayMs: Long = 30_000,
        maxSubscriptions: Int = 8,
    ): JsLiveBridge {
        val created = JsLiveBridge(
            runtime = runtime,
            idProvider = { "live#${seq.incrementAndGet()}" },
            initialDelayMs = initialDelayMs,
            maxDelayMs = maxDelayMs,
            maxSubscriptions = maxSubscriptions,
        )
        if (!runtimeStarted) {
            // 首次：启动运行时并把桥接装进去
            val started = runtime.start(
                modules = mapOf("main.js" to "globalThis.__ready = true"),
                entry = "main.js",
            ) { CompositeHostDispatcher(listOf(created.functionNames() to created)) }
            assertTrue(started.isSuccess, "运行时启动失败：${started.exceptionOrNull()}")
            runtimeStarted = true
        } else {
            // 后续：直接替换已注册的 dispatcher
            runtime.runOnRuntime { rt -> rt.registerHostFunctions(created.functionNames(), created) }
        }
        return created
    }

    @Test
    fun `open 与 message 事件按序到达，主动关闭给出 closed 并可脱离重连`() {
        val peer = Recorder()
        server.enqueue(MockResponse().withWebSocketUpgrade(peer))

        val id = watch()
        waitUntil("订阅未进入 open") { stateOf(id).optString("state") == "open" }

        val opened = next(id)
        assertEquals("open", opened.optString("type"))
        assertEquals(false, opened.optBoolean("reconnected", true))

        awaitPeer(peer)
        peer.socket?.send("hello")
        waitUntil("消息事件未入队") { stateOf(id).optInt("queued", 0) >= 1 }
        val message = next(id)
        assertEquals("message", message.optString("type"))
        assertEquals("hello", message.optString("data"))

        assertEquals("null", call("ctx.live.close", "[${quote(id)}]"))
        val closed = next(id)
        assertEquals("closed", closed.optString("type"))
        assertEquals(true, closed.optBoolean("clean", false))

        // 主动关闭后不应再重连：默认退避 1s，等 300ms 足够观察
        Thread.sleep(300)
        assertEquals(0, stateOf(id).optInt("attempts", -1), "主动关闭后不应再重连")
        assertTrue(call("ctx.live.next", "[${quote(id)}]").contains("订阅已关闭"))
    }

    @Test
    fun `断线后按指数退避自动重连并给出 reconnecting 与 reconnected open`() {
        // 换成短退避的桥；两份 upgrade 响应分别对应首连与重连
        bridge.closeAll()
        bridge = switchBridge(initialDelayMs = 50, maxDelayMs = 100)

        val peer = Recorder()
        server.enqueue(MockResponse().withWebSocketUpgrade(peer))
        server.enqueue(MockResponse().withWebSocketUpgrade(peer))

        val id = watch()
        waitUntil("首连未 open") { stateOf(id).optString("state") == "open" }
        assertEquals("open", next(id).optString("type"))

        awaitPeer(peer)
        peer.socket?.close(1000, "bye")

        // 断线回调要先投回插件线程才会产出 reconnecting，等一下再取
        waitUntil("未产出 reconnecting 事件") { stateOf(id).optInt("queued", 0) >= 1 }
        val reconnecting = next(id)
        assertEquals("reconnecting", reconnecting.optString("type"))
        assertEquals(1, reconnecting.optInt("attempt", -1))
        assertTrue(reconnecting.optDouble("delayMs", 0.0) > 0.0)

        waitUntil("未自动重连成功", timeoutMs = 5_000) {
            stateOf(id).optString("state") == "open" && peer.openCount.get() >= 2
        }
        val reopened = next(id)
        assertEquals("open", reopened.optString("type"))
        assertEquals(true, reopened.optBoolean("reconnected", false))
    }

    @Test
    fun `暂停只保留最新一条消息，恢复后投递最新`() {
        val peer = Recorder()
        server.enqueue(MockResponse().withWebSocketUpgrade(peer))

        val id = watch()
        waitUntil("订阅未进入 open") { stateOf(id).optString("state") == "open" }
        next(id) // 消费 open

        assertEquals("null", call("ctx.live.pause", "[${quote(id)}]"))
        awaitPeer(peer)
        peer.socket?.send("a")
        peer.socket?.send("b")
        peer.socket?.send("c")

        // 暂停期间不增长队列
        Thread.sleep(400)
        assertEquals(0, stateOf(id).optInt("queued", -1), "暂停期间不应入队")
        assertEquals(0, stateOf(id).optInt("dropped", -1))

        assertEquals("null", call("ctx.live.resume", "[${quote(id)}]"))
        val latest = next(id)
        assertEquals("message", latest.optString("type"))
        assertEquals("c", latest.optString("data"), "恢复后应只拿到最新一条")
    }

    @Test
    fun `closeAll 释放订阅且不再重连`() {
        bridge.closeAll()
        bridge = switchBridge(initialDelayMs = 50, maxDelayMs = 100)
        val peer = Recorder()
        server.enqueue(MockResponse().withWebSocketUpgrade(peer))

        val id = watch()
        waitUntil("订阅未进入 open") { stateOf(id).optString("state") == "open" }
        next(id)

        bridge.closeAll()
        assertTrue(
            call("ctx.live.state", "[${quote(id)}]").contains("未知订阅"),
            "closeAll 后订阅应从表里清掉",
        )

        // 等待超过退避窗口：若仍在重连，服务端会收到第二次握手
        Thread.sleep(400)
        assertEquals(1, peer.openCount.get(), "租约释放后不应再重连")
    }

    @Test
    fun `未知订阅、重复等待与订阅上限都给出明确错误`() {
        bridge.closeAll()
        bridge = switchBridge(maxSubscriptions = 1)
        val peer = Recorder()
        server.enqueue(MockResponse().withWebSocketUpgrade(peer))

        assertTrue(call("ctx.live.next", "[\"nope\"]").contains("未知订阅"))
        assertTrue(call("ctx.live.state", "[\"nope\"]").contains("未知订阅"))

        val id = watch()
        waitUntil("订阅未进入 open") { stateOf(id).optString("state") == "open" }
        next(id) // 消费 open

        // 第二个 watch 超上限
        assertTrue(
            call("ctx.live.watch", "[\"${wsUrl()}\"]").startsWith("<error:"),
            "超过订阅上限应报错",
        )

        // 同一订阅只允许一个等待者
        val firstPending = call("ctx.live.next", "[${quote(id)}]")
        assertTrue(firstPending.startsWith("<pending:"), "首个 next 应挂起：$firstPending")
        assertTrue(
            call("ctx.live.next", "[${quote(id)}]").contains("已有 next 在等待"),
            "第二个 next 应被拒绝",
        )
    }

    // ---------- 辅助 ----------

    private fun watch(): String {
        val raw = call("ctx.live.watch", "[\"${wsUrl()}\"]")
        assertTrue(!raw.startsWith("<error:"), "watch 失败：$raw")
        return raw.removeSurrounding("\"")
    }

    private fun stateOf(id: String): PluginJsonObject =
        PluginJsonObject(runCatching { call("ctx.live.state", "[${quote(id)}]") }
            .getOrElse { error("读取订阅状态失败：${it.message}") })

    private fun next(id: String): PluginJsonObject {
        val raw = call("ctx.live.next", "[${quote(id)}]")
        assertTrue(!raw.startsWith("<pending"), "next 意外挂起：$raw")
        assertTrue(!raw.startsWith("<error:"), "next 返回错误：$raw")
        return PluginJsonObject(raw)
    }

    private fun call(name: String, argsJson: String = "[]"): String =
        runtime.runOnRuntime { bridge.invoke(name, argsJson) }

    private fun wsUrl(): String = "ws://${server.hostName}:${server.port}/events"

    private fun quote(value: String): String = "\"$value\""

    private fun awaitPeer(peer: Recorder) {
        waitUntil("服务端 WebSocket 未建立") { peer.socket != null }
    }

    private fun waitUntil(message: String, timeoutMs: Long = 5_000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return
            Thread.sleep(20)
        }
        error(message)
    }

    /** 记录服务端视角的连接次数 */
    private class Recorder : WebSocketListener() {
        val openCount = AtomicInteger(0)

        @Volatile
        var socket: WebSocket? = null

        override fun onOpen(webSocket: WebSocket, response: Response) {
            openCount.incrementAndGet()
            socket = webSocket
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(code, null)
        }
    }
}
