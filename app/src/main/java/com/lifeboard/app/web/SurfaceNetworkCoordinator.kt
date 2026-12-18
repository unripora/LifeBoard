package com.lifeboard.app.web

import android.content.Context
import android.os.Looper
import androidx.core.content.ContextCompat
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import com.lifeboard.app.rust.AndroidSurfaceEch
import java.io.File

/**
 * 沉浸页网络环境的进程级协调器。
 *
 * 外站并入主进程后，`ProxyController` 的代理覆盖是进程级能力：
 * - 打开/恢复沉浸页时按网络方案设置代理（ECH 方案同时拉起本地代理）；
 * - 最小化/关闭时清理代理并停止本地代理，避免长期污染主 WebView；
 * - 证书错误回调通过 [verifyLeaf] 校验本地 ECH 代理叶子证书。
 *
 * 同一时刻只保留最后一次 apply 的配置；旧控制器释放旧 token 不会误清新配置。
 */
object SurfaceNetworkCoordinator {

    private val lock = Any()
    private var nextToken = 0L
    private var activeToken = 0L
    private var activeContext: Context? = null
    private var proxyApplied = false
    private var echDir: String? = null
    private var echPort = 0

    /**
     * 应用一份浏览环境配置，完成后在主线程回调是否成功。
     * @return 本次配置的 token，释放时传回 [release]
     */
    fun apply(
        context: Context,
        options: SurfaceLaunchOptions,
        onDone: (Boolean) -> Unit,
    ): Long {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            var result = 0L
            val main = android.os.Handler(Looper.getMainLooper())
            main.post { result = apply(context, options, onDone) }
            return result
        }
        val token = synchronized(lock) {
            nextToken += 1
            activeToken = nextToken
            nextToken
        }
        // 先停掉上一次可能残留的 ECH 本地代理
        stopEch()
        val appContext = context.applicationContext
        val mode = options.proxyMode
        val supported = runCatching {
            WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)
        }.getOrDefault(false)
        if (!supported) {
            if (mode == "direct" || mode == "manual" || mode == "ech") {
                fail(token, onDone)
                return token
            }
            synchronized(lock) { activeContext = appContext; proxyApplied = false }
            onDone(true)
            return token
        }
        var dir: String? = null
        var port = 0
        if (mode == "ech") {
            val endpoint = options.dohEndpoint?.trim().orEmpty()
            if (endpoint.isEmpty() || options.echDomains.isEmpty()) {
                fail(token, onDone)
                return token
            }
            dir = File(appContext.filesDir, "surface-ech/${options.profileName}")
                .apply { mkdirs() }
                .absolutePath
            port = runCatching {
                AndroidSurfaceEch.proxyStart(appContext, dir, endpoint, options.echQueryName, options.echDomains)
            }.getOrNull() ?: 0
            if (port <= 0) {
                fail(token, onDone)
                return token
            }
        }
        val config = when (mode) {
            "manual" -> {
                val host = options.proxyHost
                val proxyPort = options.proxyPort
                if (host.isNullOrBlank() || proxyPort == null || proxyPort !in 1..65535) {
                    stopEch(dir)
                    fail(token, onDone)
                    return token
                }
                ProxyConfig.Builder().addProxyRule("http://$host:$proxyPort").removeImplicitRules().build()
            }
            "direct" -> ProxyConfig.Builder().addDirect().build()
            "ech" -> ProxyConfig.Builder().addProxyRule("http://127.0.0.1:$port").removeImplicitRules().build()
            else -> null
        }
        synchronized(lock) {
            activeContext = appContext
            echDir = dir
            echPort = port
            proxyApplied = config != null
        }
        val executor = ContextCompat.getMainExecutor(appContext)
        val controller = ProxyController.getInstance()
        val done = { onDone(true) }
        if (config == null) {
            runCatching { controller.clearProxyOverride(executor, done) }
                .onFailure { fail(token, onDone) }
        } else {
            runCatching { controller.setProxyOverride(config, executor, done) }
                .onFailure { fail(token, onDone) }
        }
        return token
    }

    /** 释放本次配置；只有当前生效的 token 才会真正清理代理与 ECH 本地代理 */
    fun release(token: Long) {
        if (token == 0L) return
        val shouldClear: Boolean
        val appContext: Context?
        synchronized(lock) {
            if (activeToken != token) return
            activeToken = 0L
            shouldClear = proxyApplied
            proxyApplied = false
            appContext = activeContext
            activeContext = null
        }
        stopEch()
        if (shouldClear && appContext != null) {
            val supported = runCatching {
                WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)
            }.getOrDefault(false)
            if (supported) {
                runCatching {
                    ProxyController.getInstance().clearProxyOverride(
                        ContextCompat.getMainExecutor(appContext),
                    ) { }
                }
            }
        }
    }

    /** WebView 证书错误回调：只放行当前 ECH 本地代理签发且主机名匹配的叶子证书 */
    fun verifyLeaf(certDer: ByteArray, host: String): Boolean {
        if (certDer.isEmpty() || host.isEmpty()) return false
        val dir: String?
        val port: Int
        synchronized(lock) {
            dir = echDir
            port = echPort
        }
        if (dir.isNullOrEmpty() || port <= 0) return false
        val safeDir = dir ?: return false
        return runCatching { AndroidSurfaceEch.verifyWebviewLeaf(safeDir, certDer, host) }
            .getOrDefault(false)
    }

    private fun stopEch() {
        val dir: String?
        synchronized(lock) {
            dir = echDir
            echDir = null
            echPort = 0
        }
        if (!dir.isNullOrEmpty()) runCatching { AndroidSurfaceEch.proxyStop(dir) }
    }

    private fun stopEch(dir: String?) {
        if (!dir.isNullOrEmpty()) runCatching { AndroidSurfaceEch.proxyStop(dir) }
    }

    private fun fail(token: Long, onDone: (Boolean) -> Unit) {
        synchronized(lock) {
            if (activeToken == token) {
                activeToken = 0L
                proxyApplied = false
            }
        }
        onDone(false)
    }
}
