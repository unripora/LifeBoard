package com.lifeboard.app.web

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume

/**
 * 主进程侧的跨进程沉浸页客户端。绑定到 `:surface` 进程的 [RemoteSurfaceService]，
 * 所有请求带编号与超时；服务断开时立即收敛挂起回调，避免 Promise 永远悬着。
 */
object RemoteSurfaceClient {
    private var appContext: Context? = null
    private var service: Messenger? = null
    private var binding = false
    private val lock = Any()
    private val outbox = ArrayDeque<Message>()
    private val main = Handler(Looper.getMainLooper())
    private val incoming = Messenger(Handler(Looper.getMainLooper()) { message ->
        dispatch(message)
        true
    })
    private val pendingReads = ConcurrentHashMap<String, (Boolean, String?) -> Unit>()
    private val pendingFetch = ConcurrentHashMap<String, (String) -> Unit>()
    private val sequence = AtomicLong(0)
    @Volatile
    private var activePlugin: String? = null

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            if (binder == null) return
            val messenger = Messenger(binder)
            val queued = synchronized(lock) {
                service = messenger
                binding = true
                outbox.toList().also { outbox.clear() }
            }
            runCatching {
                messenger.send(Message.obtain(null, RemoteSurfaceService.MSG_SUBSCRIBE).apply {
                    replyTo = incoming
                })
            }
            queued.forEach { message -> runCatching { messenger.send(message) } }
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            synchronized(lock) {
                service = null
                binding = false
            }
            notifyProcessLost()
            failPending("沉浸页进程已断开")
        }

        override fun onBindingDied(name: ComponentName?) {
            synchronized(lock) {
                service = null
                binding = false
            }
            notifyProcessLost()
            failPending("沉浸页进程已断开")
        }
    }

    fun init(context: Context) {
        synchronized(lock) {
            if (appContext == null) appContext = context.applicationContext
        }
    }

    fun open(
        pluginId: String,
        instanceId: String,
        url: String,
        resolutionId: String,
        options: SurfaceLaunchOptions,
    ): Boolean {
        val data = Bundle().apply {
            putString(RemoteSurfaceService.KEY_PLUGIN, pluginId)
            putString(RemoteSurfaceService.KEY_INSTANCE, instanceId)
            putString(RemoteSurfaceService.KEY_URL, url)
            putString(RemoteSurfaceService.KEY_RESOLUTION, resolutionId)
            putString(SurfaceLaunchOptions.EXTRA_PROXY_MODE, options.proxyMode)
            putString(SurfaceLaunchOptions.EXTRA_PROXY_HOST, options.proxyHost)
            putInt(SurfaceLaunchOptions.EXTRA_PROXY_PORT, options.proxyPort ?: 0)
            putString(SurfaceLaunchOptions.EXTRA_PROFILE_NAME, options.profileName)
            putString(SurfaceLaunchOptions.EXTRA_SKIN_ORIGIN, options.skinOrigin)
            putString(SurfaceLaunchOptions.EXTRA_SKIN_SCRIPT, options.skinScript)
            putString(SurfaceLaunchOptions.EXTRA_SKIN_STYLE, options.skinStyle)
            putString(SurfaceLaunchOptions.EXTRA_DOH_ENDPOINT, options.dohEndpoint)
            putString(SurfaceLaunchOptions.EXTRA_ECH_QUERY_NAME, options.echQueryName)
            putStringArrayList(SurfaceLaunchOptions.EXTRA_ECH_DOMAINS, ArrayList(options.echDomains))
        }
        activePlugin = pluginId
        return send(Message.obtain(null, RemoteSurfaceService.MSG_OPEN).apply { this.data = data })
    }

    fun close(): Boolean {
        val data = Bundle().apply {
            putString(RemoteSurfaceService.KEY_REQUEST, nextId())
        }
        return send(Message.obtain(null, RemoteSurfaceService.MSG_CLOSE).apply { this.data = data })
    }

    fun minimize(): Boolean {
        val data = Bundle().apply {
            putString(RemoteSurfaceService.KEY_REQUEST, nextId())
        }
        return send(Message.obtain(null, RemoteSurfaceService.MSG_MINIMIZE).apply { this.data = data })
    }

    fun readActive(
        expectPluginId: String?,
        specJson: String,
        callback: (Boolean, String?) -> Unit,
    ): Boolean {
        val requestId = nextId()
        pendingReads[requestId] = callback
        main.postDelayed({
            pendingReads.remove(requestId)?.invoke(false, null)
        }, 12_000)
        val data = Bundle().apply {
            putString(RemoteSurfaceService.KEY_REQUEST, requestId)
            putString(RemoteSurfaceService.KEY_SPEC, specJson)
            putString(RemoteSurfaceService.KEY_PLUGIN, expectPluginId.orEmpty())
        }
        val ok = send(Message.obtain(null, RemoteSurfaceService.MSG_READ).apply { this.data = data })
        if (!ok) {
            pendingReads.remove(requestId)
            callback(false, null)
        }
        return ok
    }

    fun fetchJson(
        pluginId: String,
        url: String,
        options: SurfaceLaunchOptions,
        callback: (String) -> Unit,
    ): Boolean {
        val requestId = nextId()
        pendingFetch[requestId] = callback
        main.postDelayed({
            pendingFetch.remove(requestId)?.invoke(errorJson("页面取数超时"))
        }, 45_000)
        val data = Bundle().apply {
            putString(RemoteSurfaceService.KEY_REQUEST, requestId)
            putString(RemoteSurfaceService.KEY_PLUGIN, pluginId)
            putString(RemoteSurfaceService.KEY_URL, url)
            putString(SurfaceLaunchOptions.EXTRA_PROXY_MODE, options.proxyMode)
            putString(SurfaceLaunchOptions.EXTRA_PROXY_HOST, options.proxyHost)
            putInt(SurfaceLaunchOptions.EXTRA_PROXY_PORT, options.proxyPort ?: 0)
            putString(SurfaceLaunchOptions.EXTRA_PROFILE_NAME, options.profileName)
            putString(SurfaceLaunchOptions.EXTRA_SKIN_ORIGIN, options.skinOrigin)
            putString(SurfaceLaunchOptions.EXTRA_SKIN_SCRIPT, options.skinScript)
            putString(SurfaceLaunchOptions.EXTRA_SKIN_STYLE, options.skinStyle)
            putString(SurfaceLaunchOptions.EXTRA_DOH_ENDPOINT, options.dohEndpoint)
            putString(SurfaceLaunchOptions.EXTRA_ECH_QUERY_NAME, options.echQueryName)
            putStringArrayList(SurfaceLaunchOptions.EXTRA_ECH_DOMAINS, ArrayList(options.echDomains))
        }
        val ok = send(Message.obtain(null, RemoteSurfaceService.MSG_FETCH_JSON).apply { this.data = data })
        if (!ok) {
            pendingFetch.remove(requestId)
            callback(errorJson("无法连接沉浸页进程"))
        }
        return ok
    }

    suspend fun fetchJsonSuspend(
        pluginId: String,
        url: String,
        options: SurfaceLaunchOptions,
    ): String = withTimeoutOrNull(45_000) {
        suspendCancellableCoroutine { continuation ->
            val accepted = fetchJson(pluginId, url, options) { result ->
                if (continuation.isActive) continuation.resume(result)
            }
            if (!accepted && continuation.isActive) {
                continuation.resume(errorJson("无法连接沉浸页进程"))
            }
        }
    } ?: errorJson("页面取数超时")

    private fun nextId(): String = "s${sequence.incrementAndGet()}"

    private fun errorJson(message: String): String = """{"ok":false,"error":"$message"}"""

    private fun send(message: Message): Boolean {
        message.replyTo = incoming
        synchronized(lock) {
            val existing = service
            if (existing != null) {
                return runCatching {
                    existing.send(message)
                    true
                }.getOrDefault(false)
            }
            if (!ensureBoundLocked()) return false
            if (outbox.size >= 64) return false
            outbox.addLast(message)
            return true
        }
    }

    private fun ensureBoundLocked(): Boolean {
        if (binding) return true
        val context = appContext ?: return false
        binding = true
        val ok = runCatching {
            context.bindService(
                Intent(context, RemoteSurfaceService::class.java),
                connection,
                Context.BIND_AUTO_CREATE,
            )
        }.getOrDefault(false)
        if (!ok) binding = false
        return ok
    }

    private fun failPending(message: String) {
        val reads = pendingReads.keys.toList()
        reads.forEach { key -> pendingReads.remove(key)?.invoke(false, null) }
        val fetches = pendingFetch.keys.toList()
        fetches.forEach { key -> pendingFetch.remove(key)?.invoke(errorJson(message)) }
    }

    private fun notifyProcessLost() {
        val pluginId = activePlugin ?: return
        activePlugin = null
        SiteSurfaceActivity.dispatchClosed(pluginId)
    }

    private fun dispatch(message: Message) {
        val data = message.data ?: return
        when (message.what) {
            RemoteSurfaceService.MSG_EVENT -> {
                val event = data.getString(RemoteSurfaceService.KEY_EVENT)
                val pluginId = data.getString(RemoteSurfaceService.KEY_PLUGIN).orEmpty()
                if (event == "closed") {
                    if (activePlugin == pluginId) activePlugin = null
                    SiteSurfaceActivity.dispatchClosed(pluginId)
                } else if (event == "minimized") {
                    if (activePlugin == pluginId) activePlugin = null
                    SiteSurfaceActivity.dispatchMinimized(pluginId)
                }
            }
            RemoteSurfaceService.MSG_RESULT_READ -> {
                val requestId = data.getString(RemoteSurfaceService.KEY_REQUEST) ?: return
                val started = data.getBoolean(RemoteSurfaceService.KEY_STARTED)
                val payload = data.getString(RemoteSurfaceService.KEY_PAYLOAD)
                pendingReads.remove(requestId)?.invoke(started, payload)
            }
            RemoteSurfaceService.MSG_RESULT_FETCH -> {
                val requestId = data.getString(RemoteSurfaceService.KEY_REQUEST) ?: return
                val payload = data.getString(RemoteSurfaceService.KEY_PAYLOAD).orEmpty()
                pendingFetch.remove(requestId)?.invoke(payload)
            }
        }
    }
}
