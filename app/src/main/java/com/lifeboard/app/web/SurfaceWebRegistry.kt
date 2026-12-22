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
 * 进程级沉浸页注册表（多会话）。
 *
 * 管理多个内嵌页面控制器：同一时刻只有一个前台可见（active），其余折叠保活；
 * `surfaceId` 由宿主生成、单调递增且不复用，事件与定向命令（show/minimize/close）
 * 都按它归属。瞬态取数页面与读取/同源取数的限流入口保持不变。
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

    data class OpenResult(val reused: Boolean, val sessionId: String, val surfaceId: String)

    /** 地址长度上限：正常站点地址远小于此，超长视为异常输入 */
    private const val MAX_URL_LENGTH = 2048
    /** 默认活跃会话上限 */
    const val MAX_SESSIONS = 3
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
    private val lock = Any()
    /** surfaceId → 控制器；按创建顺序保存，末尾通常是最近的 */
    private val surfaces = LinkedHashMap<String, SurfaceWebContent>()
    /** 自然键（pluginId + instanceId）→ surfaceId；同键复用同一会话 */
    private val keyToSurface = HashMap<String, String>()
    private var activeId: String? = null
    private var nextSurfaceSeq = 0L

    @Volatile
    private var transient: SurfaceWebContent? = null
    private var transientDrained = false
    private val transientRequests = CopyOnWriteArrayList<PendingJsonFetch>()
    private val pendingBoots = ConcurrentHashMap.newKeySet<String>()
    private val readStamps = ArrayDeque<Long>()

    private val callbacks = object : SurfaceCallbacks {
        override fun onVisibilityChanged(controller: SurfaceWebContent, visible: Boolean) {
            if (controller.transient) return
            if (visible) {
                if (isActive(controller)) host?.setSurfaceVisible(true)
            } else if (isActive(controller)) {
                host?.setSurfaceVisible(false)
            }
        }

        override fun onMinimized(
            controller: SurfaceWebContent,
            pluginId: String,
            sessionId: String,
            snapshot: String?,
        ) {
            if (controller.transient) return
            val payload = eventPayload(controller).let { base ->
                if (!snapshot.isNullOrEmpty()) {
                    buildJsonObject {
                        base.forEach { (key, value) -> put(key, value) }
                        put("snapshot", snapshot)
                    }
                } else {
                    base
                }
            }
            synchronized(lock) {
                if (activeId == controller.surfaceId) activeId = null
            }
            emit("surface.container.minimized", payload)
        }

        override fun onClosed(controller: SurfaceWebContent, pluginId: String, sessionId: String) {
            if (controller.transient) return
            val payload = eventPayload(controller)
            synchronized(lock) {
                surfaces.remove(controller.surfaceId)
                val key = keyOf(controller.pluginId, controller.instanceId)
                if (keyToSurface[key] == controller.surfaceId) keyToSurface.remove(key)
                if (activeId == controller.surfaceId) activeId = null
            }
            host?.setSurfaceVisible(activeId != null)
            emit("surface.container.closed", payload)
        }

        override fun onPageLoaded(controller: SurfaceWebContent, pluginId: String, sessionId: String) {
            if (controller.transient) return
            emit("surface.container.loaded", eventPayload(controller))
        }

        override fun onCloseRequested(controller: SurfaceWebContent, pluginId: String, sessionId: String) {
            if (controller.transient) return
            emit("surface.container.closeRequested", eventPayload(controller))
        }

        override fun onPageFinished(controller: SurfaceWebContent, url: String) {
            if (controller === transient) drainTransient(controller)
        }

        override fun onFinishRequested(controller: SurfaceWebContent) {
            if (controller.transient) {
                closeTransient(controller, failPending = true)
            } else {
                close(controller.surfaceId)
            }
        }
    }

    private fun keyOf(pluginId: String, instanceId: String): String = "$pluginId\u0000$instanceId"

    private fun isActive(controller: SurfaceWebContent): Boolean =
        synchronized(lock) { activeId == controller.surfaceId }

    private fun eventPayload(controller: SurfaceWebContent): JsonObject =
        buildJsonObject {
            put("pluginId", controller.pluginId)
            put("instanceId", controller.instanceId)
            if (controller.surfaceId.isNotEmpty()) put("surfaceId", controller.surfaceId)
            if (controller.sessionId.isNotEmpty()) put("sessionId", controller.sessionId)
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
        val all = synchronized(lock) {
            val list = surfaces.values.toList()
            surfaces.clear()
            keyToSurface.clear()
            activeId = null
            list
        }
        all.forEach { it.destroy() }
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
        val key = keyOf(request.pluginId, request.instanceId)
        var previousActive: SurfaceWebContent? = null
        val created: SurfaceWebContent
        var surfaceId: String
        var reused: Boolean
        var existingToShow: SurfaceWebContent? = null

        synchronized(lock) {
            val existingId = keyToSurface[key]
            val existing = existingId?.let { surfaces[it] }?.takeIf { !it.isDestroyed }
            if (existing != null) {
                existing.reuse(
                    request.pluginId,
                    request.instanceId,
                    request.url,
                    request.resolutionId,
                    request.options,
                    request.sessionId,
                )
                surfaceId = existing.surfaceId
                reused = true
                val prevId = activeId
                if (prevId != null && prevId != surfaceId) {
                    previousActive = surfaces[prevId]
                }
                activeId = surfaceId
                existingToShow = existing
                created = existing // 占位，下面直接返回
            } else {
                if (surfaces.size >= MAX_SESSIONS) return null
                surfaceId = "surface-${++nextSurfaceSeq}"
                created = SurfaceWebContent(
                    activity = host.activity,
                    transient = false,
                    pluginIdArg = request.pluginId,
                    instanceIdArg = request.instanceId,
                    urlArg = request.url,
                    resolutionIdArg = request.resolutionId,
                    optionsArg = request.options,
                    sessionIdArg = request.sessionId,
                    callbacks = callbacks,
                    surfaceIdArg = surfaceId,
                )
                surfaces[surfaceId] = created
                keyToSurface[key] = surfaceId
                val prevId = activeId
                if (prevId != null) {
                    previousActive = surfaces[prevId]
                }
                activeId = surfaceId
                reused = false
            }
        }
        val previous = previousActive
        if (previous != null && previous !== created && !previous.isMinimized) {
            previous.minimize()
        }
        if (reused) {
            existingToShow?.show()
            host.setSurfaceVisible(true)
        } else {
            host.attachSurface(created.rootView)
            created.start()
            host.setSurfaceVisible(true)
        }
        return OpenResult(reused = reused, sessionId = request.sessionId, surfaceId = surfaceId)
    }

    /** 关闭指定会话；不传 surfaceId 时关闭当前前台会话；幂等 */
    fun close(surfaceId: String? = null): Boolean {
        val targetId = surfaceId?.takeIf { it.isNotBlank() } ?: synchronized(lock) { activeId }
        ?: return false
        val controller = synchronized(lock) {
            val found = surfaces[targetId] ?: return false
            surfaces.remove(targetId)
            val key = keyOf(found.pluginId, found.instanceId)
            if (keyToSurface[key] == targetId) keyToSurface.remove(key)
            if (activeId == targetId) activeId = null
            found
        }
        controller.destroy()
        host?.setSurfaceVisible(activeId != null)
        return true
    }

    /** 折叠指定会话；不传 surfaceId 时折叠当前前台会话 */
    fun minimize(surfaceId: String? = null): Boolean {
        val targetId = surfaceId?.takeIf { it.isNotBlank() } ?: synchronized(lock) { activeId }
        ?: return false
        val controller = synchronized(lock) {
            if (activeId == targetId) activeId = null
            surfaces[targetId]
        } ?: return false
        val minimized = controller.minimize()
        if (minimized) host?.setSurfaceVisible(activeId != null)
        return minimized
    }

    /** 恢复指定折叠会话为前台：旧前台折叠保活，新前台置顶显示 */
    fun show(surfaceId: String): Boolean {
        val targetId = surfaceId.trim()
        var previous: SurfaceWebContent? = null
        val target = synchronized(lock) {
            val found = surfaces[targetId]?.takeIf { !it.isDestroyed } ?: return false
            if (activeId != targetId) {
                previous = activeId?.let { surfaces[it] }
                activeId = targetId
            }
            found
        }
        previous?.let { if (!it.isMinimized) it.minimize() }
        target.show()
        host?.setSurfaceVisible(true)
        return true
    }

    fun closeCurrent(): Boolean = close(null)

    fun minimizeCurrent(): Boolean = minimize(null)

    fun handleBackIfVisible(): Boolean {
        val controller = synchronized(lock) { activeId?.let { surfaces[it] } } ?: return false
        if (!controller.isVisible()) return false
        return controller.handleBack()
    }

    fun deliverHostEvent(event: String, payload: JsonElement?) {
        val controller = synchronized(lock) { activeId?.let { surfaces[it] } } ?: return
        controller.deliverHostEvent(event, payload)
    }

    fun onHostStart() {
        snapshotAll().forEach { it.onHostStart() }
        transient?.onHostStart()
    }

    fun onHostStop() {
        snapshotAll().forEach { it.onHostStop() }
        transient?.onHostStop()
    }

    fun onHostResume() {
        snapshotAll().forEach { it.onHostResume() }
    }

    fun onHostPause() {
        snapshotAll().forEach { it.onHostPause() }
        transient?.onHostPause()
    }

    /** 当前全部非瞬态控制器，active 优先 */
    private fun snapshotAll(): List<SurfaceWebContent> = synchronized(lock) {
        val active = activeId?.let { surfaces[it] }
        if (active == null) surfaces.values.toList()
        else listOf(active) + surfaces.values.filter { it !== active }
    }

    /**
     * 按插件 + 实例挑选控制器。
     *
     * - `instanceId` 非空时精确匹配；
     * - 未指定实例时优先默认实例（空串）；同插件多实例且无默认实例时拒绝猜测，返回 null。
     */
    private fun findController(pluginId: String, instanceId: String?): SurfaceWebContent? {
        val candidates = snapshotAll().filter {
            !it.isDestroyed && !it.isPluginPage && it.pluginId == pluginId &&
                (instanceId == null || it.instanceId == instanceId)
        }
        if (instanceId != null) return candidates.firstOrNull()
        return candidates.firstOrNull { it.instanceId.isEmpty() }
            ?: candidates.singleOrNull()
    }

    /**
     * 宿主读取站点页面的结构化信息（只读、按分钟限流、结果限 64KB）。
     * 返回 false 表示没有可用容器、目标不是外站，或已触发限流。
     */
    fun readActive(
        spec: JsonObject,
        expectPluginId: String? = null,
        instanceId: String? = null,
        callback: (String) -> Unit,
    ): Boolean {
        val controller = if (expectPluginId == null) {
            synchronized(lock) { activeId?.let { surfaces[it] } }
        } else {
            findController(expectPluginId, instanceId)
        } ?: return false
        if (controller.isPluginPage || controller.isDestroyed) return false
        if (!permit(READ_LIMIT_PER_MINUTE)) return false
        controller.readPage(spec, callback)
        return true
    }

    /**
     * 发起同源 GET 取 JSON。
     *
     * 优先复用已打开（前台或折叠）且属于该插件的沉浸页；没有时静默创建一个
     * 不挂载的一次性页面，取完即销毁，不打扰用户。
     */
    fun fetchJsonWithOptions(
        url: String,
        expectPluginId: String,
        options: SurfaceLaunchOptions,
        instanceId: String? = null,
        callback: (String) -> Unit,
    ): Boolean {
        if (!permit(JSON_LIMIT_PER_MINUTE)) {
            callback(errorJson("页面取数过于频繁，请稍后再试"))
            return false
        }
        val active = findController(expectPluginId, instanceId)
        if (active != null && !active.isPluginPage && !active.isDestroyed) {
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
        instanceId: String? = null,
    ): String = withTimeoutOrNull(45_000) {
        suspendCancellableCoroutine { continuation ->
            fetchJsonWithOptions(url, pluginId, options, instanceId) { result ->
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
