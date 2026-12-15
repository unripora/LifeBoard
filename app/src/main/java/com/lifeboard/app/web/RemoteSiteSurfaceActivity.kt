package com.lifeboard.app.web

import android.webkit.WebView
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.lifeboard.app.rust.AndroidSurfaceEch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

/**
 * 外站沉浸页的独立进程实现（`android:process=":surface"`）。
 *
 * 主进程只负责插件运行与界面；这里只承载第三方站点，按插件实例设置 WebView
 * Profile，并在导航前应用跟随系统/直连/手动代理/ECH 本地代理。插件包内页仍留在
 * 主进程的 [SiteSurfaceActivity]，避免在子进程重复启动 Rust 核心。
 */
class RemoteSiteSurfaceActivity : SiteSurfaceActivity() {

    companion object {
        @Volatile
        private var dataDirPrepared = false
    }

    private var options: SurfaceLaunchOptions = SurfaceLaunchOptions()
    private var echProxyDir: String? = null
    private var echProxyPort: Int = 0

    override fun beforeWebViewCreated() {
        options = SurfaceLaunchOptions.fromIntent(intent)
        // 必须在子进程创建任何 WebView 之前调用，且全进程只能调用一次。
        if (!dataDirPrepared) {
            WebView.setDataDirectorySuffix("surface")
            dataDirPrepared = true
        }
        if (options.proxyMode == "ech") {
            val endpoint = options.dohEndpoint?.trim().orEmpty()
            if (endpoint.isEmpty() || options.echDomains.isEmpty()) return
            val dir = File(applicationContext.filesDir, "surface-ech/${options.profileName}")
                .apply { mkdirs() }
                .absolutePath
            val port = runCatching {
                AndroidSurfaceEch.proxyStart(
                    applicationContext,
                    dir,
                    endpoint,
                    options.echQueryName,
                    options.echDomains,
                )
            }.getOrNull() ?: 0
            if (port > 0) {
                echProxyDir = dir
                echProxyPort = port
            }
        }
    }

    override fun onWebViewCreated(view: WebView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return
        runCatching { WebViewCompat.setProfile(view, options.profileName) }
    }

    override suspend fun applySkin(resolutionId: String) {
        val origin = options.skinOrigin ?: return
        val script = options.skinScript ?: return
        val style = options.skinStyle ?: return
        withContext(Dispatchers.Main) {
            skinInjector?.activate(resolutionId, origin, script, style)
        }
    }

    override fun loadWithSkin(url: String) {
        val mode = options.proxyMode
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
            if (mode == "direct" || mode == "manual" || mode == "ech") {
                finish()
                return
            }
            super.loadWithSkin(url)
            return
        }
        val controller = ProxyController.getInstance()
        val executor = mainExecutor
        when (mode) {
            "manual" -> {
                val host = options.proxyHost
                val port = options.proxyPort
                if (host.isNullOrBlank() || port == null || port !in 1..65535) {
                    finish()
                    return
                }
                val config = ProxyConfig.Builder()
                    .addProxyRule("http://$host:$port")
                    .removeImplicitRules()
                    .build()
                controller.setProxyOverride(config, executor) {
                    if (!isFinishing && !isDestroyed) super.loadWithSkin(url)
                }
            }
            "direct" -> {
                val config = ProxyConfig.Builder().addDirect().build()
                controller.setProxyOverride(config, executor) {
                    if (!isFinishing && !isDestroyed) super.loadWithSkin(url)
                }
            }
            "ech" -> {
                val port = echProxyPort
                if (port <= 0) {
                    finish()
                    return
                }
                val config = ProxyConfig.Builder()
                    .addProxyRule("http://127.0.0.1:$port")
                    .removeImplicitRules()
                    .build()
                controller.setProxyOverride(config, executor) {
                    if (!isFinishing && !isDestroyed) super.loadWithSkin(url)
                }
            }
            else -> controller.clearProxyOverride(executor) {
                if (!isFinishing && !isDestroyed) super.loadWithSkin(url)
            }
        }
    }

    override fun onDestroy() {
        if (options.proxyMode == "ech" && WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
            runCatching { ProxyController.getInstance().clearProxyOverride(mainExecutor) { } }
        }
        echProxyDir?.let { dir ->
            AndroidSurfaceEch.proxyStop(dir)
            echProxyDir = null
            echProxyPort = 0
        }
        super.onDestroy()
    }
}
