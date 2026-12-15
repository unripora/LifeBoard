package com.lifeboard.app.web

import android.app.Service
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

/**
 * 主进程与 `:surface` 进程之间的沉浸页桥。
 *
 * 关闭、最小化、页面读取和同源取数都转发到本进程内的 [SiteSurfaceActivity]
 * 静态入口；页面销毁事件通过客户端 Messenger 回主进程。请求和结果都带编号，
 * 客户端断连或超时由调用方收敛，不把挂起请求留在另一个进程。
 */
class RemoteSurfaceService : Service() {

    companion object {
        const val MSG_OPEN = 1
        const val MSG_CLOSE = 2
        const val MSG_MINIMIZE = 3
        const val MSG_READ = 4
        const val MSG_FETCH_JSON = 5
        const val MSG_SUBSCRIBE = 6

        const val MSG_EVENT = 10
        const val MSG_RESULT_READ = 11
        const val MSG_RESULT_FETCH = 12
        const val MSG_RESULT_COMMAND = 13

        const val KEY_REQUEST = "request"
        const val KEY_PLUGIN = "plugin"
        const val KEY_INSTANCE = "instance"
        const val KEY_URL = "url"
        const val KEY_RESOLUTION = "resolution"
        const val KEY_SPEC = "spec"
        const val KEY_EVENT = "event"
        const val KEY_STARTED = "started"
        const val KEY_PAYLOAD = "payload"
        const val KEY_OK = "ok"
    }

    private val handler = Handler(Looper.getMainLooper())
    private val incoming = Messenger(Handler(Looper.getMainLooper()) { message ->
        handle(message)
        true
    })
    private var client: Messenger? = null
    private var activeKey: String? = null
    private var pendingOpen: Intent? = null
    private var pendingKey: String? = null
    private var offClosed: (() -> Unit)? = null
    private var offMinimized: (() -> Unit)? = null

    override fun onCreate() {
        super.onCreate()
        SiteSurfaceActivity.setAppContext(applicationContext)
        offClosed = SiteSurfaceActivity.addClosedListener { pluginId ->
            forwardEvent("closed", pluginId)
            onActivityGone()
        }
        offMinimized = SiteSurfaceActivity.addMinimizedListener { pluginId ->
            forwardEvent("minimized", pluginId)
            onActivityGone()
        }
    }

    override fun onDestroy() {
        offClosed?.invoke()
        offMinimized?.invoke()
        offClosed = null
        offMinimized = null
        pendingOpen = null
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder = incoming.binder

    private fun onActivityGone() {
        if (pendingOpen != null) {
            startPendingOpen()
        } else {
            activeKey = null
        }
    }

    private fun startPendingOpen() {
        val intent = pendingOpen ?: return
        val key = pendingKey
        pendingOpen = null
        pendingKey = null
        // 等旧 Activity 的销毁回调跑到窗口管理器后再创建同一进程的新页面。
        handler.postDelayed({
            activeKey = key
            runCatching { startActivity(intent) }
        }, 80)
    }

    private fun optionsOf(data: Bundle?): SurfaceLaunchOptions = SurfaceLaunchOptions(
        proxyMode = data?.getString(SurfaceLaunchOptions.EXTRA_PROXY_MODE) ?: "system",
        proxyHost = data?.getString(SurfaceLaunchOptions.EXTRA_PROXY_HOST),
        proxyPort = data?.getInt(SurfaceLaunchOptions.EXTRA_PROXY_PORT, 0)?.takeIf { it > 0 },
        profileName = data?.getString(SurfaceLaunchOptions.EXTRA_PROFILE_NAME) ?: "default",
        skinOrigin = data?.getString(SurfaceLaunchOptions.EXTRA_SKIN_ORIGIN),
        skinScript = data?.getString(SurfaceLaunchOptions.EXTRA_SKIN_SCRIPT),
        skinStyle = data?.getString(SurfaceLaunchOptions.EXTRA_SKIN_STYLE),
        dohEndpoint = data?.getString(SurfaceLaunchOptions.EXTRA_DOH_ENDPOINT),
        upstreamHost = data?.getString(SurfaceLaunchOptions.EXTRA_UPSTREAM_HOST),
        upstreamPort = data?.getInt(SurfaceLaunchOptions.EXTRA_UPSTREAM_PORT, 0)?.takeIf { it > 0 },
    )

    private fun handle(message: Message) {
        message.replyTo?.let { client = it }
        val data = message.data
        when (message.what) {
            MSG_SUBSCRIBE -> Unit
            MSG_OPEN -> open(data)
            MSG_CLOSE -> {
                val requestId = data?.getString(KEY_REQUEST)
                if (requestId != null) replyCommand(requestId, SiteSurfaceActivity.finishCurrent())
            }
            MSG_MINIMIZE -> {
                val requestId = data?.getString(KEY_REQUEST)
                if (requestId != null) replyCommand(requestId, SiteSurfaceActivity.minimizeCurrent())
            }
            MSG_READ -> read(data)
            MSG_FETCH_JSON -> fetchJson(data)
        }
    }

    private fun open(data: Bundle?) {
        val pluginId = data?.getString(KEY_PLUGIN).orEmpty()
        val instanceId = data?.getString(KEY_INSTANCE).orEmpty()
        val url = data?.getString(KEY_URL).orEmpty()
        val resolutionId = data?.getString(KEY_RESOLUTION).orEmpty()
        val options = optionsOf(data)
        val intent = Intent(this, RemoteSiteSurfaceActivity::class.java).apply {
            putExtra(SiteSurfaceActivity.EXTRA_URL, url)
            putExtra(SiteSurfaceActivity.EXTRA_PLUGIN_ID, pluginId)
            putExtra(SiteSurfaceActivity.EXTRA_INSTANCE_ID, instanceId)
            putExtra(SiteSurfaceActivity.EXTRA_RESOLUTION_ID, resolutionId)
            options.writeTo(this)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val key = listOf(
            pluginId,
            instanceId,
            options.proxyMode,
            options.proxyHost.orEmpty(),
            options.proxyPort?.toString().orEmpty(),
            options.profileName,
        ).joinToString("|")
        if (!SiteSurfaceActivity.hasActive()) {
            activeKey = key
            runCatching { startActivity(intent) }
        } else if (activeKey == key) {
            runCatching { startActivity(intent) }
        } else {
            pendingOpen = intent
            pendingKey = key
            if (!SiteSurfaceActivity.finishCurrent()) startPendingOpen()
        }
    }

    private fun read(data: Bundle?) {
        val requestId = data?.getString(KEY_REQUEST) ?: return
        val specJson = data?.getString(KEY_SPEC).orEmpty()
        val expectPluginId = data?.getString(KEY_PLUGIN)?.takeIf { it.isNotBlank() }
        val spec = runCatching {
            Json.parseToJsonElement(specJson) as JsonObject
        }.getOrNull()
        if (spec == null) {
            replyRead(requestId, started = false, payload = null)
            return
        }
        val started = SiteSurfaceActivity.readActive(spec, expectPluginId) { result ->
            replyRead(requestId, started = true, payload = result)
        }
        if (!started) replyRead(requestId, started = false, payload = null)
    }

    private fun fetchJson(data: Bundle?) {
        val requestId = data?.getString(KEY_REQUEST) ?: return
        val url = data?.getString(KEY_URL).orEmpty()
        val pluginId = data?.getString(KEY_PLUGIN).orEmpty()
        val options = optionsOf(data)
        SiteSurfaceActivity.fetchJsonWithOptions(url, pluginId, options) { result ->
            val message = Message.obtain(null, MSG_RESULT_FETCH)
            message.data = Bundle().apply {
                putString(KEY_REQUEST, requestId)
                putString(KEY_PAYLOAD, result)
            }
            runCatching { client?.send(message) }
        }
    }

    private fun replyRead(requestId: String, started: Boolean, payload: String?) {
        val message = Message.obtain(null, MSG_RESULT_READ)
        message.data = Bundle().apply {
            putString(KEY_REQUEST, requestId)
            putBoolean(KEY_STARTED, started)
            putString(KEY_PAYLOAD, payload)
        }
        runCatching { client?.send(message) }
    }

    private fun replyCommand(requestId: String, ok: Boolean) {
        val message = Message.obtain(null, MSG_RESULT_COMMAND)
        message.data = Bundle().apply {
            putString(KEY_REQUEST, requestId)
            putBoolean(KEY_OK, ok)
        }
        runCatching { client?.send(message) }
    }

    private fun forwardEvent(event: String, pluginId: String) {
        val message = Message.obtain(null, MSG_EVENT)
        message.data = Bundle().apply {
            putString(KEY_EVENT, event)
            putString(KEY_PLUGIN, pluginId)
        }
        runCatching { client?.send(message) }
    }
}
