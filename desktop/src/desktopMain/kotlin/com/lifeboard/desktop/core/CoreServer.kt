package com.lifeboard.desktop.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** 业务桥处理函数的抽象，便于协议层单测不依赖完整业务装配 */
internal fun interface CoreRequestHandler {
    /** 返回 `{ok,result|error}` 的 JSON 字符串（即 `ApplicationBridge.handle` 的语义） */
    suspend fun handle(method: String, params: JsonElement?): String
}

/**
 * Kotlin 核心的 NDJSON 会话（Phase 2.1 / 2.2）。
 *
 * 职责边界：
 * - 读线程只**分帧 / 分类 / 完成 pending**，绝不等待业务或反向 RPC；
 * - 业务处理在 [scope] 里独立并发，不阻塞读线程；
 * - 写按整行串行（[ProtocolWriter]），等待响应时不持有写锁；
 * - 核心 → 壳的原生能力（`host_request`）自带 pending 与超时；
 * - 核心就绪前业务请求排队（上限 64），`core.ready` 之后放行。
 *
 * 「就绪」只限制前端业务请求，原生能力在 bootstrap 前就可用——初始化阶段
 * 也可能需要弹文件框或发通知。
 */
internal class CoreServer(
    private val reader: LineReader,
    private val writer: ProtocolWriter,
    private val handler: CoreRequestHandler,
    private val generation: String,
    private val scope: CoroutineScope,
    private val onNotificationClick: (String?) -> Unit = {},
    private val onStopped: () -> Unit = {},
    private val defaultTimeoutMs: Long = CoreProtocol.DEFAULT_REQUEST_TIMEOUT_MS,
    private val dialogTimeoutMs: Long = CoreProtocol.DIALOG_TIMEOUT_MS,
    private val log: (String) -> Unit = { System.err.println("[core] $it") },
) {

    private val seq = AtomicLong(0)
    private val pendingHost = ConcurrentHashMap<String, CompletableDeferred<JsonElement>>()
    private val running = AtomicBoolean(true)
    private val stoppedNotified = AtomicBoolean(false)
    private val queueLock = Any()
    private val queued = ArrayDeque<CoreRequest>()

    @Volatile
    private var ready = false

    private var readerThread: Thread? = null

    /** 启动读线程。调用后立即返回，不阻塞启动方 */
    fun start() {
        readerThread = Thread({ readLoop() }, "core-stdin").apply {
            isDaemon = true
            start()
        }
    }

    /** bootstrap 完成：先推 `core.ready`，再放行就绪前排队的业务请求 */
    fun markReady() {
        val toDispatch: List<CoreRequest>
        synchronized(queueLock) {
            ready = true
            toDispatch = queued.toList()
            queued.clear()
        }
        writeControl(CoreProtocol.OP_CORE_READY, id = null)
        toDispatch.forEach(::dispatch)
    }

    /** 把一个业务事件推给壳（核心 → Rust） */
    fun emitEvent(event: String, payload: JsonElement?) {
        if (!running.get()) return
        write(
            buildJsonObject {
                put("v", CoreProtocol.VERSION)
                put("type", CoreProtocol.TYPE_EVENT)
                put("event", event)
                put("payload", payload ?: JsonNull)
            },
        )
    }

    /**
     * 向壳发起一次原生能力请求，挂起等待应答。
     *
     * 超时会清理 pending，但**不代表写操作一定撤销**；调用方不得自动重放。
     */
    suspend fun hostRequest(method: String, params: JsonElement?): JsonElement {
        if (!running.get()) throw HostRequestException("CORE_STOPPED", "核心已停止")
        val id = "core-$generation-${seq.incrementAndGet()}"
        val deferred = CompletableDeferred<JsonElement>()
        pendingHost[id] = deferred
        write(
            buildJsonObject {
                put("v", CoreProtocol.VERSION)
                put("type", CoreProtocol.TYPE_HOST_REQUEST)
                put("id", id)
                put("method", method)
                put("params", params ?: JsonNull)
            },
        )
        val timeout = if (method.startsWith(CoreProtocol.HOST_FILE_PREFIX)) {
            dialogTimeoutMs
        } else {
            defaultTimeoutMs
        }
        return try {
            withTimeout(timeout) { deferred.await() }
        } catch (e: TimeoutCancellationException) {
            throw HostRequestException("TIMEOUT", "宿主请求超时：$method")
        } finally {
            pendingHost.remove(id)
        }
    }

    /** 主动停止（外部收到退出信号时调用） */
    fun stop() {
        if (!running.compareAndSet(true, false)) return
        runCatching { reader.close() }
        readerThread?.let { runCatching { it.interrupt() } }
        val reason = HostRequestException("CORE_STOPPED", "核心已停止")
        pendingHost.values.forEach { it.completeExceptionally(reason) }
        pendingHost.clear()
        synchronized(queueLock) { queued.clear() }
        runCatching { scope.cancel() }
        if (stoppedNotified.compareAndSet(false, true)) runCatching { onStopped() }
    }

    // ───────────────────────── 读线程 ─────────────────────────

    private fun readLoop() {
        try {
            while (running.get()) {
                when (val result = reader.readLine()) {
                    LineReader.Result.Eof -> {
                        log("标准输入结束")
                        break
                    }
                    is LineReader.Result.TooLong -> {
                        fault("超长协议行（丢弃 ${result.discardedBytes} 字节）")
                        return
                    }
                    is LineReader.Result.Line -> handleLine(result.value)
                }
            }
        } catch (t: Throwable) {
            if (running.get()) fault("读取标准输入失败：${t.message ?: t::class.simpleName}")
        } finally {
            stop()
        }
    }

    private fun handleLine(raw: String) {
        if (raw.isBlank()) return
        val obj = parseJsonObject(raw) ?: run {
            fault("非法 JSON 行")
            return
        }
        when (obj.string("type")) {
            CoreProtocol.TYPE_RESPONSE -> handleResponse(obj)
            CoreProtocol.TYPE_REQUEST -> handleRequest(obj)
            CoreProtocol.TYPE_CONTROL -> handleControl(obj)
            else -> fault("未知消息类型：${obj.string("type")}")
        }
    }

    private fun handleRequest(obj: JsonObject) {
        val id = obj.string("id")
        val method = obj.string("method")
        if (id.isNullOrBlank() || method.isNullOrBlank()) {
            writeError(id ?: "-", "BAD_REQUEST", "request 缺少 id 或 method")
            return
        }
        val request = CoreRequest(id, method, obj["params"])
        if (!ready) {
            synchronized(queueLock) {
                if (!ready) {
                    if (queued.size >= CoreProtocol.MAX_QUEUED_REQUESTS) {
                        writeError(id, "OVERLOADED", "核心未就绪且队列已满")
                        return
                    }
                    queued.addLast(request)
                    return
                }
            }
        }
        dispatch(request)
    }

    private fun dispatch(request: CoreRequest) {
        scope.launch {
            val bridgeJson = try {
                handler.handle(request.method, request.params)
            } catch (t: Throwable) {
                writeError(request.id, "INTERNAL", t.message ?: t::class.simpleName ?: "未知错误")
                return@launch
            }
            writeBridgeResponse(request.id, bridgeJson)
        }
    }

    private fun writeBridgeResponse(id: String, bridgeJson: String) {
        val parsed = parseJsonObject(bridgeJson)
        if (parsed == null) {
            writeError(id, "INTERNAL", "业务应答不是 JSON 对象")
            return
        }
        write(
            buildJsonObject {
                parsed.forEach { (key, value) -> put(key, value) }
                // 协议字段优先于业务字段，避免被业务结果覆盖
                put("v", CoreProtocol.VERSION)
                put("type", CoreProtocol.TYPE_RESPONSE)
                put("id", id)
            },
        )
    }

    private fun handleResponse(obj: JsonObject) {
        val id = obj.string("id") ?: return
        val deferred = pendingHost.remove(id)
        if (deferred == null) {
            // 迟到 / 未知 / 超时后的响应：丢弃并记脱敏日志
            log("忽略迟到或未知的响应：$id")
            return
        }
        val ok = (obj["ok"] as? JsonPrimitive)?.booleanOrNull ?: false
        if (ok) {
            deferred.complete(obj["result"] ?: JsonNull)
        } else {
            val error = obj["error"] as? JsonObject
            val code = error?.string("code") ?: "HOST_ERROR"
            val message = error?.string("message") ?: "宿主返回错误"
            deferred.completeExceptionally(HostRequestException(code, message))
        }
    }

    private fun handleControl(obj: JsonObject) {
        when (val op = obj.string("op")) {
            CoreProtocol.OP_SHUTDOWN -> {
                val id = obj.string("id")
                if (id != null) {
                    write(
                        buildJsonObject {
                            put("v", CoreProtocol.VERSION)
                            put("type", CoreProtocol.TYPE_RESPONSE)
                            put("id", id)
                            put("ok", true)
                            putJsonObject("result") {}
                        },
                    )
                }
                log("收到 shutdown")
                stop()
            }
            CoreProtocol.OP_NOTIFICATION_CLICK -> {
                val payload = when (val raw = obj["payload"]) {
                    null, JsonNull -> null
                    is JsonPrimitive -> raw.contentOrNull
                    else -> null
                }
                onNotificationClick(payload)
            }
            else -> fault("未知 control op：$op")
        }
    }

    // ───────────────────────── 写出 ─────────────────────────

    private fun writeControl(op: String, id: String?) {
        write(
            buildJsonObject {
                put("v", CoreProtocol.VERSION)
                put("type", CoreProtocol.TYPE_CONTROL)
                if (id != null) put("id", id)
                put("op", op)
            },
        )
    }

    private fun writeError(id: String, code: String, message: String) {
        write(
            buildJsonObject {
                put("v", CoreProtocol.VERSION)
                put("type", CoreProtocol.TYPE_RESPONSE)
                put("id", id)
                put("ok", false)
                putJsonObject("error") {
                    put("code", code)
                    put("message", message)
                }
            },
        )
    }

    private fun write(obj: JsonObject) {
        runCatching { writer.writeLine(encodeLine(obj)) }
            .onFailure { log("写协议行失败：${it.message}") }
    }

    /** 协议故障：必须可见，不能靠「跳过坏行」掩盖污染 */
    private fun fault(message: String) {
        log("协议故障：$message")
        write(
            buildJsonObject {
                put("v", CoreProtocol.VERSION)
                put("type", CoreProtocol.TYPE_CONTROL)
                put("op", "core.fault")
                put("message", message)
            },
        )
        stop()
    }

    private fun JsonObject.string(key: String): String? =
        (this[key] as? JsonPrimitive)?.contentOrNull
}
