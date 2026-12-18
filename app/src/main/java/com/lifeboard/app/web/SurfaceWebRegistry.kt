package com.lifeboard.app.web

import android.app.Activity
import android.net.Uri
import android.view.View
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume

/**
 * 进程级沉浸页注册表。
 *
 * 管理当前内嵌页面控制器、瞬态取数页面与页面读取/同源取数的限流入口；
 * 事件经 [Host] 回传宿主（`WebShellActivity`）再发到前端桥。
 */
object SurfaceWebRegistry {

    /** 宿主（WebShellActivity）暴露给沉浸页的界面能力 */
    interface Host {
        val activity: Activity
        fun attachSurface(view: View)
        fun setSurfaceVisible(visible: Boolean)
        fun emitSurfaceEvent(event: String, payload: JsonObject)
    }

    /** `surface.container.open` 的参数 */
    data class OpenRequest(
        val pluginId: String,
        val instanceId: String,
        val url: String,
        val resolutionId: String,
        val options: SurfaceLaunchOptions,
        val sessionId: String,
    )

    data class OpenResult(val reused: Boolean, val sessionId: String)

    /** 地址长度上限：正常站点地址远小于此，超长视为异常输入 */
    private const val MAX_URL_LENGTH = 2048
    private const val READ_LIMIT_PER_MINUTE = 30
    private const val JSON_LIMIT_PER_MINUTE = 30

    private class PendingJsonFetch(
        val url: String,
        val pluginId: String,
        val options: SurfaceLaunchOptions,
        val callback: (String) -> Unit,
    ) {
        /** 已经回过结果，兜底清理时跳过 */
        val done = AtomicBoolean(false)
    }

    @Volatile
    private var host: Host? = null
    @Volatile
    private var current: SurfaceWebContent? = null
    @Volatile
    private var transient: SurfaceWebContent? = null
    private var transientDrained = false
    private val transientRequests = CopyOnWriteArrayList<PendingJsonFetch>()
    private val pendingBoots = ConcurrentHashMap.newKeySet<String>()
    private val readStamps = ArrayDeque<Long>()

    private val callbacks = object : SurfaceCallbacks {
        override fun onVisibilityChanged(controller: SurfaceWebContent, visible: Boolean) {
            if (!controller.transient) host?.setSurfaceVisible(visible)
        }

        override fun onMinimized(
            controller: SurfaceWebContent,
            pluginId: String,
            sessionId: String,
            snapshot: String?,
        ) {
            if (controller.transient) return
            emit(
                "surface.container.minimized",
                buildJsonObject {
                    put("pluginId", pluginId)
                    if (sessionId.isNotEmpty()) put("sessionId", sessionId)
                    if (!snapshot.isNullOrEmpty()) put("snapshot", snapshot)
                },
            )
        }

        override fun onClosed(controller: SurfaceWebContent, pluginId: String, sessionId: String) {
            if (controller.transient) return
            if (current === controller) current = null
            emit(
                "surface.container.closed",
                buildJsonObject {
                    put("pluginId", pluginId)
                    if (sessionId.isNotEmpty()) put("sessionId", sessionId)
                },
            )
        }

        override fun onPageLoaded(controller: SurfaceWebContent, pluginId: String, sessionId: String) {
            if (controller.transient) return
            emit(
                "surface.container.loaded",
                buildJsonObject {
                    put("pluginId", pluginId)
                    if (sessionId.isNotEmpty()) put("sessionId", sessionId)
                },
            )
        }

        override fun onCloseRequested(controller: SurfaceWebContent, pluginId: String, sessionId: String) {
            if (controller.transient) return
            emit(
                "surface.container.closeRequested",
                buildJsonObject {
                    put("pluginId", pluginId)
                    if (sessionId.isNotEmpty()) put("sessionId", sessionId)
                },
            )
        }

        override fun onPageFinished(controller: SurfaceWebContent, url: String) {
            if (controller === transient) drainTransient(controller)
        }

        override fun onFinishRequested(controller: SurfaceWebContent) {
            closeController(controller, failPending = true)
        }
    }

    private fun emit(event: String, payload: JsonObject) {
        host?.emitSurfaceEvent(event, payload)
    }

    fun bindHost(next: Host) {
        val previous = host
        if (previous === next) return
        if (previous != null) unbindHost(previous)
        host = next
    }

    fun unbindHost(target: Host) {
        if (host !== target) return
        // 先摘掉宿主，销毁过程中的事件不再往已销毁的界面桥里推
        host = null
        val visible = current
        current = null
        visible?.destroy()
        val pending = transient
        transient = null
        transientDrained = false
        pending?.destroy()
        pendingBoots.clear()
        failRequests(null, "页面已关闭，取数中断")
    }

    fun open(host: Host, request: OpenRequest): OpenResult? {
        if (request.pluginId.isBlank() || !isLoadableUrl(request.url)) return null
        bindHost(host)
        val existing = current
        if (existing != null && !existing.isDestroyed) {
            if (existing.pluginId == request.pluginId && existing.instanceId == request.instanceId) {
                existing.reuse(
                    request.pluginId,
                    request.instanceId,
                    request.url,
                    request.resolutionId,
                    request.options,
                    request.sessionId,
                )
                return OpenResult(reused = true, sessionId = request.sessionId)
            }
            current = null
            existing.destroy()
        }
        val controller = SurfaceWebContent(
            activity = host.activity,
            transient = false,
            pluginIdArg = request.pluginId,
            instanceIdArg = request.instanceId,
            urlArg = request.url,
            resolutionIdArg = request.resolutionId,
            optionsArg = request.options,
            sessionIdArg = request.sessionId,
            callbacks = callbacks,
        )
        current = controller
        host.attachSurface(controller.rootView)
        controller.start()
        return OpenResult(reused = false, sessionId = request.sessionId)
    }

    fun closeCurrent(): Boolean {
        val controller = current ?: return false
        current = null
        controller.destroy()
        return true
    }

    fun minimizeCurrent(): Boolean = current?.minimize() ?: false

    fun handleBackIfVisible(): Boolean {
        val controller = current ?: return false
        if (!controller.isVisible()) return false
        return controller.handleBack()
    }

    fun deliverHostEvent(event: String, payload: JsonElement?) {
        current?.deliverHostEvent(event, payload)
    }

    fun onHostStart() {
        current?.onHostStart()
        transient?.onHostStart()
    }

    fun onHostStop() {
        current?.onHostStop()
        transient?.onHostStop()
    }

    fun onHostResume() {
        current?.onHostResume()
    }

    fun onHostPause() {
        current?.onHostPause()
        transient?.onHostPause()
    }

    /**
     * 宿主读取当前站点页面的结构化信息（只读、按分钟限流、结果限 64KB）。
     * 返回 false 表示没有可用容器、目标不是外站，或已触发限流。
     */
    fun readActive(
        spec: JsonObject,
        expectPluginId: String? = null,
        callback: (String) -> Unit,
    ): Boolean {
        val controller = current ?: return false
        if (controller.isPluginPage || controller.isDestroyed) return false
        if (expectPluginId != null && controller.pluginId != expectPluginId) return false
        if (!permit(READ_LIMIT_PER_MINUTE)) return false
        controller.readPage(spec, callback)
        return true
    }

    /**
     * 发起同源 GET 取 JSON。
     *
     * 优先复用当前打开的、属于该插件的沉浸页；没有时静默创建一个不挂载的
     * 一次性页面，取完即销毁，不打扰用户。
     */
    fun fetchJsonWithOptions(
        url: String,
        expectPluginId: String,
        options: SurfaceLaunchOptions,
        callback: (String) -> Unit,
    ): Boolean {
        if (!permit(JSON_LIMIT_PER_MINUTE)) {
            callback(errorJson("页面取数过于频繁，请稍后再试"))
            return false
        }
        val active = current
        if (active != null && !active.isPluginPage && !active.isDestroyed &&
            active.pluginId == expectPluginId
        ) {
            active.runJsonFetch(url) { raw -> callback(active.decodeJsonFetch(raw)) }
            return true
        }
        val targetHost = Uri.parse(url).host
        if (host?.activity == null || targetHost.isNullOrBlank()) {
            callback(errorJson("宿主界面尚未就绪"))
            return false
        }
        transientRequests += PendingJsonFetch(url, expectPluginId, options, callback)
        bootNextTransient()
        return true
    }

    /** 挂起版本：给插件侧 `ctx.surface.json` 使用 */
    suspend fun fetchJson(
        pluginId: String,
        url: String,
        options: SurfaceLaunchOptions,
    ): String = withTimeoutOrNull(45_000) {
        suspendCancellableCoroutine { continuation ->
            fetchJsonWithOptions(url, pluginId, options) { result ->
                if (continuation.isActive) continuation.resume(result)
            }
        }
    } ?: errorJson("页面取数超时")

    private fun bootNextTransient() {
        if (transient != null) return
        val next = transientRequests.firstOrNull {
            !it.done.get() && !pendingBoots.contains(it.pluginId)
        } ?: return
        val activity = host?.activity ?: return
        val targetHost = Uri.parse(next.url).host
        if (targetHost.isNullOrBlank()) {
            transientRequests.remove(next)
            if (next.done.compareAndSet(false, true)) next.callback(errorJson("取数地址不合法"))
            bootNextTransient()
            return
        }
        pendingBoots += next.pluginId
        transientDrained = false
        val controller = SurfaceWebContent(
            activity = activity,
            transient = true,
            pluginIdArg = next.pluginId,
            instanceIdArg = "",
            urlArg = "https://$targetHost",
            resolutionIdArg = "",
            optionsArg = next.options,
            sessionIdArg = "",
            callbacks = callbacks,
        )
        transient = controller
        controller.start()
    }

    private fun drainTransient(controller: SurfaceWebContent) {
        if (transient !== controller) return
        val id = controller.pluginId
        pendingBoots -= id
        if (transientDrained) return
        val pending = transientRequests.filter { it.pluginId == id && !it.done.get() }
        if (pending.isEmpty()) {
            closeTransient(controller, failPending = false)
            return
        }
        transientDrained = true
        var remaining = pending.size
        pending.forEach { request ->
            transientRequests.remove(request)
            controller.runJsonFetch(request.url) { raw ->
                val result = controller.decodeJsonFetch(raw)
                if (request.done.compareAndSet(false, true)) request.callback(result)
                remaining -= 1
                if (remaining <= 0) closeTransient(controller, failPending = false)
            }
        }
    }

    private fun closeController(controller: SurfaceWebContent, failPending: Boolean) {
        if (controller === current) {
            current = null
            controller.destroy()
            return
        }
        closeTransient(controller, failPending)
    }

    private fun closeTransient(controller: SurfaceWebContent, failPending: Boolean) {
        if (transient !== controller) {
            controller.destroy()
            return
        }
        transient = null
        transientDrained = false
        pendingBoots.remove(controller.pluginId)
        if (failPending) failRequests(controller.pluginId, "无法打开页面取数")
        controller.destroy()
        bootNextTransient()
    }

    private fun failRequests(pluginId: String?, reason: String) {
        val snapshot = transientRequests.toList()
        snapshot.forEach { request ->
            if (pluginId == null || request.pluginId == pluginId) {
                transientRequests.remove(request)
                if (request.done.compareAndSet(false, true)) request.callback(errorJson(reason))
            }
        }
    }

    private fun permit(limit: Int): Boolean {
        val now = System.currentTimeMillis()
        synchronized(readStamps) {
            while (readStamps.isNotEmpty() && now - readStamps.first() > 60_000) {
                readStamps.removeFirst()
            }
            if (readStamps.size >= limit) return false
            readStamps.addLast(now)
            return true
        }
    }

    private fun errorJson(message: String): String =
        buildJsonObject {
            put("ok", false)
            put("error", message)
        }.toString()

    private fun isLoadableUrl(raw: String?): Boolean {
        val value = raw?.trim().orEmpty()
        if (value.isEmpty() || value.length > MAX_URL_LENGTH) return false
        val uri = runCatching { Uri.parse(value) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        if (!uri.userInfo.isNullOrEmpty()) return false
        return !uri.host.isNullOrEmpty()
    }
}
