package com.lifeboard.shared.plugin.js

import com.lifeboard.jsengine.HostFunctionDispatcher
import com.lifeboard.jsengine.JsRuntime
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.plugin.json.PluginJson
import com.lifeboard.shared.plugin.json.PluginJsonArray
import com.lifeboard.shared.plugin.json.PluginJsonObject
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * 宿主托管的实时订阅，暴露为 `ctx.live.*`。
 *
 * ## 与 `ctx.ws` 的分工
 *
 * `ctx.ws` 是原始连接：建连、收发、关闭全部由插件自己管，掉线了要自己重连。
 * `ctx.live` 是**托管订阅**：宿主负责断线重连（指数退避）、心跳、暂停/恢复，
 * 插件只消费事件。绝大多数「订阅服务端推送」的插件应该用这个，
 * 只有需要自己控制握手/重连策略时才落到 `ctx.ws`。
 *
 * ## 为什么是拉取模型
 *
 * 宿主函数只能收 JSON，JS 回调传不进来，所以没有 `subscribe(url, cb)` 这种写法。
 * 插件用循环拉事件：
 *
 * ```js
 * const id = ctx.live.watch('wss://gw/events');
 * for (;;) {
 *   const ev = await ctx.live.next(id);
 *   if (ev.type === 'closed') break;
 *   if (ev.type === 'message') handle(ev.data);
 * }
 * ```
 *
 * ## 线程模型
 *
 * OkHttp 回调与重连定时器都在别的线程，**一律**经 [JsPluginRuntime.post]
 * 投回插件专用单线程再改状态，因此 [Conn] 上的字段只在插件线程读写。
 * [closeAll] 是唯一允许跨线程进入的入口：它只 cancel socket、清表、停定时器。
 */
class JsLiveBridge(
    private val runtime: JsPluginRuntime,
    /**
     * 订阅 id / 等待 token 生成器，必须进程级唯一。
     *
     * 与 WS 桥同理：插件重载后序号若从头开始，旧运行时里同名的 Promise
     * 会被后来的结果意外落地。
     */
    private val idProvider: () -> String,
    private val client: OkHttpClient = sharedClient(),
    /** 首次重连延迟，后续按 2 的幂增长，测试可注入更小的值 */
    private val initialDelayMs: Long = INITIAL_RECONNECT_DELAY_MS,
    /** 重连延迟上限 */
    private val maxDelayMs: Long = MAX_RECONNECT_DELAY_MS,
    /** 单插件并发订阅上限，防止一个 bug 循环建出成百上千条连接 */
    private val maxSubscriptions: Int = MAX_SUBSCRIPTIONS,
) : HostFunctionDispatcher {

    /** 订阅表：订阅 id → 订阅。已关闭的订阅保留在表里，`state` 仍可读 */
    private val conns = ConcurrentHashMap<String, Conn>()

    /**
     * 钉扎自签 CA 之后的 client。
     *
     * 与 WS 桥同理：`ctx.http.trustCa` 装好的 CA 必须同时作用于 `wss://`，
     * 否则表现是「能登录但实时订阅连不上」。
     */
    @Volatile
    private var pinnedClient: OkHttpClient? = null

    /** 重连调度。守护线程，宿主退出不阻塞 */
    private val scheduler: ScheduledExecutorService =
        Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "js-plugin-live").apply { isDaemon = true }
        }

    fun installPinnedCa(caDer: ByteArray) {
        synchronized(this) {
            pinnedClient = PluginTls.pin(client, caDer)
        }
    }

    private fun baseClient(): OkHttpClient = synchronized(this) { pinnedClient ?: client }

    fun functionNames(): List<String> = JsHostFunctions.LIVE

    fun install(rt: JsRuntime) {
        rt.registerHostFunctions(functionNames(), this)
    }

    override fun invoke(name: String, argsJson: String): String {
        val args = runCatching { PluginJsonArray(argsJson) }.getOrElse { PluginJsonArray() }
        return when (name) {
            "ctx.live.watch" -> watch(args)
            "ctx.live.next" -> next(args)
            "ctx.live.pause" -> setPaused(args, paused = true)
            "ctx.live.resume" -> setPaused(args, paused = false)
            "ctx.live.close" -> closeSubscription(args)
            "ctx.live.state" -> state(args)
            else -> HostFunctionDispatcher.error("unknown live function: $name")
        }
    }

    // ---------- 六个能力 ----------

    private fun watch(args: PluginJsonArray): String {
        val url = args.optStringOrNull(0)
            ?: return HostFunctionDispatcher.error("watch 需要 url")
        // 已终结的订阅只是留给 state 查看终态，不该占用并发额度，也不该无限累积
        conns.entries.removeIf { it.value.closed }
        if (conns.size >= maxSubscriptions) {
            return HostFunctionDispatcher.error("实时订阅数量已达上限（$maxSubscriptions）")
        }
        val headers = args.optJSONObject(1)?.optJSONObject("headers")
        val headerMap = LinkedHashMap<String, String>()
        headers?.keys()?.forEach { key -> headerMap[key] = headers.optString(key) }

        val id = idProvider()
        val conn = Conn(id = id, url = url, headers = headerMap)
        conns[id] = conn
        // watch 同步返回 id；首个连接结果通过 open/closed 事件给出，
        // 这样插件不必处理「Promise 成功但连接马上又掉了」的两段状态
        openSocket(conn)
        return PluginJson.quote(id)
    }

    private fun next(args: PluginJsonArray): String {
        val conn = connOf(args) ?: return unknownConn(args)
        if (conn.waiter != null) {
            // 同一条订阅只允许一个等待者，两个挂起的 next 会争抢事件
            return HostFunctionDispatcher.error("该订阅已有 next 在等待")
        }
        conn.queue.removeFirstOrNull()?.let { return it.toJson() }
        if (conn.closed) {
            return HostFunctionDispatcher.error("订阅已关闭")
        }
        val token = idProvider()
        conn.waiter = token
        return HostFunctionDispatcher.pending(token)
    }

    private fun setPaused(args: PluginJsonArray, paused: Boolean): String {
        val conn = connOf(args) ?: return unknownConn(args)
        conn.paused = paused
        if (paused) {
            // 暂停后只保留最新一条消息：恢复时要的是「当前状态」，
            // 不是暂停期间攒下的一长串历史
            val latest = conn.queue.filterIsInstance<Event.Message>().lastOrNull()
            conn.queue.removeAll { it is Event.Message }
            if (latest != null) conn.pendingLatest = latest
        } else {
            val latest = conn.pendingLatest
            conn.pendingLatest = null
            if (latest != null) dispatch(conn, latest)
        }
        return "null"
    }

    private fun closeSubscription(args: PluginJsonArray): String {
        val conn = connOf(args) ?: return unknownConn(args)
        if (conn.closed) return "null"
        conn.userClosed = true
        conn.closed = true
        conn.state = STATE_CLOSED
        conn.socket?.let { socket ->
            runCatching { socket.close(CLOSE_NORMAL, null) }.onFailure { socket.cancel() }
        }
        dispatch(conn, Event.Closed(CLOSE_NORMAL, "", clean = true, error = null))
        return "null"
    }

    private fun state(args: PluginJsonArray): String {
        val conn = connOf(args) ?: return unknownConn(args)
        return PluginJsonObject().apply {
            put("state", conn.state)
            put("paused", conn.paused)
            put("queued", conn.queue.size)
            put("dropped", conn.dropped)
            put("attempts", conn.attempts)
        }.toString()
    }

    // ---------- 连接与重连（只在插件线程） ----------

    /** 建立一条连接。调用方必须已经在插件线程上 */
    private fun openSocket(conn: Conn) {
        if (conn.closed || conn.userClosed) return
        val request = runCatching {
            val builder = Request.Builder().url(conn.url)
            conn.headers.forEach { (key, value) -> builder.header(key, value) }
            builder.build()
        }.getOrElse { e ->
            // 地址/请求头非法：重连也不会变好，直接终结并给出可读原因
            terminate(conn, error = "WebSocket 地址或请求头无效：${e.message ?: conn.url}")
            return
        }
        conn.state = STATE_CONNECTING
        conn.reconnectScheduled = false
        conn.socket = baseClient().newWebSocket(request, Listener(conn.id))
    }

    /** 连接异常断开：按指数退避安排重连，并告知插件正在重连 */
    private fun scheduleReconnect(conn: Conn) {
        if (conn.closed || conn.userClosed) return
        conn.state = STATE_CONNECTING
        conn.socket = null
        if (conn.reconnectScheduled) return
        conn.attempts += 1
        val delay = backoff(conn.attempts)
        conn.reconnectScheduled = true
        dispatch(conn, Event.Reconnecting(conn.attempts, delay))
        scheduler.schedule(
            {
                runtime.post {
                    val current = conns[conn.id] ?: return@post
                    if (current.closed || current.userClosed) return@post
                    openSocket(current)
                }
            },
            delay,
            TimeUnit.MILLISECONDS,
        )
    }

    /** 终结一条订阅：置终态并投递 closed 事件，不再重连 */
    private fun terminate(conn: Conn, code: Int = CLOSE_NORMAL, reason: String = "", error: String? = null) {
        conn.closed = true
        conn.userClosed = true
        conn.state = STATE_CLOSED
        conn.socket?.let { runCatching { it.cancel() } }
        conn.socket = null
        dispatch(conn, Event.Closed(code, reason, clean = error == null, error = error))
    }

    /**
     * 把事件交给等待方，或入队。
     *
     * 暂停期间的消息不进队列，只替换 [Conn.pendingLatest]——恢复时投递最新一条。
     * 控制事件（open/reconnecting/closed）不受暂停影响，否则插件会看不到连接状态。
     */
    private fun dispatch(conn: Conn, event: Event) {
        if (event is Event.Message && conn.paused) {
            conn.pendingLatest = event
            return
        }
        val waiter = conn.waiter
        if (waiter != null) {
            conn.waiter = null
            val rt = runCatching { runtime.runtimeRef() }.getOrNull() ?: return
            rt.resolvePromise(waiter, event.toJson())
            rt.drainJobs()
            return
        }
        enqueue(conn, event)
    }

    private fun enqueue(conn: Conn, event: Event) {
        if (conn.queue.size >= MAX_QUEUED_EVENTS) {
            conn.queue.removeFirstOrNull()
            conn.dropped++
            if (!conn.dropWarned) {
                conn.dropWarned = true
                AppLogger.warn("实时订阅待消费事件超过 $MAX_QUEUED_EVENTS，开始丢弃最旧事件（插件消费过慢）")
            }
        }
        conn.queue.addLast(event)
    }

    // ---------- 生命周期 ----------

    /**
     * 关闭全部订阅并停止重连调度。
     *
     * 由 `JsPluginLoader.closeEntry` 在运行时关闭前调用：订阅必须随租约释放，
     * 否则插件 idle 停机后连接还挂着，后台仍有回调往已销毁的运行时投递。
     */
    fun closeAll() {
        conns.values.forEach { conn ->
            conn.userClosed = true
            conn.closed = true
            conn.state = STATE_CLOSED
            conn.waiter = null
            conn.socket?.let { runCatching { it.cancel() } }
            conn.socket = null
        }
        conns.clear()
        scheduler.shutdownNow()
    }

    // ---------- 辅助 ----------

    private fun connOf(args: PluginJsonArray): Conn? = args.optStringOrNull(0)?.let { conns[it] }

    private fun unknownConn(args: PluginJsonArray): String =
        HostFunctionDispatcher.error("未知订阅：${args.optStringOrNull(0) ?: "(缺少 id)"}")

    private fun backoff(attempt: Int): Long {
        val shift = (attempt - 1).coerceIn(0, 30)
        val raw = initialDelayMs shl shift
        // shl 可能溢出成负数，用除法兜底：超过上限一律取上限
        return if (raw <= 0 || raw > maxDelayMs) maxDelayMs else raw
    }

    /** OkHttp 回调线程 → 插件线程的唯一通路 */
    private inner class Listener(private val connId: String) : WebSocketListener() {

        override fun onOpen(webSocket: WebSocket, response: Response) {
            runtime.post { rt ->
                val conn = conns[connId] ?: return@post
                if (conn.closed || conn.userClosed) return@post
                conn.state = STATE_OPEN
                val reconnected = conn.hasConnectedOnce
                conn.hasConnectedOnce = true
                conn.attempts = 0
                conn.reconnectScheduled = false
                dispatch(conn, Event.Open(reconnected))
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (text.toByteArray(Charsets.UTF_8).size > MAX_MESSAGE_BYTES) {
                runtime.post {
                    val conn = conns[connId] ?: return@post
                    if (!conn.closed) {
                        terminate(conn, error = "单帧超过 $MAX_MESSAGE_BYTES 字节，已关闭订阅")
                    }
                }
                return
            }
            runtime.post { conns[connId]?.let { dispatch(it, Event.Message(text)) } }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            runtime.post {
                val conn = conns[connId] ?: return@post
                if (!conn.binaryWarned) {
                    conn.binaryWarned = true
                    AppLogger.warn("实时订阅只投递文本帧，二进制帧已丢弃（订阅 ${conn.id}）")
                }
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            val replied = runCatching { webSocket.close(code, null) }.getOrDefault(false)
            if (!replied) webSocket.cancel()
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            runtime.post { conns[connId]?.let { scheduleReconnect(it) } }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            // 断线原因只进日志：插件侧收到的是 reconnecting 事件，
            // 传输层细节（DNS/证书/超时）对它没有可执行价值
            AppLogger.debug("实时订阅 $connId 断开：${t.message}")
            runtime.post { conns[connId]?.let { scheduleReconnect(it) } }
        }
    }

    /** 一条订阅的可变状态；只在插件线程读写 */
    private class Conn(
        val id: String,
        val url: String,
        val headers: Map<String, String>,
    ) {
        var socket: WebSocket? = null

        /** 当前连接状态：connecting / open / closed（closing 只用于 ws 的原始模型） */
        var state: String = STATE_CONNECTING

        /** 是否暂停投递 */
        var paused: Boolean = false

        /** 暂停期间保留的最新一条消息 */
        var pendingLatest: Event.Message? = null

        val queue = ArrayDeque<Event>()

        /** 正在等事件的 `next` token，同一时刻最多一个 */
        var waiter: String? = null

        var dropped: Int = 0
        var dropWarned: Boolean = false
        var binaryWarned: Boolean = false

        /** 已连续重连次数，成功 open 后清零 */
        var attempts: Int = 0

        /** 是否成功连过至少一次，用于区分首次 open 与重连 open */
        var hasConnectedOnce: Boolean = false

        /** 已安排重连，避免同一断线触发多次调度 */
        var reconnectScheduled: Boolean = false

        /** 插件主动关闭 */
        var userClosed: Boolean = false

        /** 终态 */
        var closed: Boolean = false
    }

    /** 交给 JS 的事件。`type` 字段用于插件侧分派 */
    private sealed class Event {
        abstract fun toJson(): String

        class Open(val reconnected: Boolean) : Event() {
            override fun toJson(): String = PluginJsonObject().apply {
                put("type", "open")
                put("reconnected", reconnected)
            }.toString()
        }

        class Message(val data: String) : Event() {
            override fun toJson(): String = PluginJsonObject().apply {
                put("type", "message")
                put("data", data)
            }.toString()
        }

        class Reconnecting(val attempt: Int, val delayMs: Long) : Event() {
            override fun toJson(): String = PluginJsonObject().apply {
                put("type", "reconnecting")
                put("attempt", attempt)
                // PluginJsonObject 没有 Long 重载；毫秒值用 Double 下发，JS 侧仍是数字
                put("delayMs", delayMs.toDouble())
            }.toString()
        }

        class Closed(
            val code: Int,
            val reason: String,
            val clean: Boolean,
            val error: String?,
        ) : Event() {
            override fun toJson(): String = PluginJsonObject().apply {
                put("type", "closed")
                put("code", code)
                put("reason", reason)
                put("clean", clean)
                if (error == null) putNull("error") else put("error", error)
            }.toString()
        }
    }

    companion object {
        const val STATE_CONNECTING = "connecting"
        const val STATE_OPEN = "open"
        const val STATE_CLOSED = "closed"

        /** 单插件并发订阅上限 */
        private const val MAX_SUBSCRIPTIONS = 8

        /** 单条订阅待消费事件上界。与 ws 的 512 相比更小：订阅事件通常可合并 */
        private const val MAX_QUEUED_EVENTS = 256

        /** 单帧上限：4 MiB，与 ws 一致 */
        private const val MAX_MESSAGE_BYTES = 4 * 1024 * 1024

        private const val INITIAL_RECONNECT_DELAY_MS = 1_000L
        private const val MAX_RECONNECT_DELAY_MS = 30_000L

        private const val CLOSE_NORMAL = 1000

        /**
         * 实时订阅专用 client。
         *
         * `readTimeout(0)` 避免空闲连接被当成超时切断；`pingInterval(30s)`
         * 是 WebSocket 层心跳，用来发现「对端已死但 TCP 还没断」的半开连接——
         * 这类连接不会触发 onFailure，没有 ping 会一直静默到下次写失败。
         */
        private fun sharedClient(): OkHttpClient = LIVE_CLIENT

        private val LIVE_CLIENT: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .writeTimeout(30, TimeUnit.SECONDS)
                .pingInterval(30, TimeUnit.SECONDS)
                .build()
        }
    }
}
