package com.lifeboard.app.web

import android.app.Activity
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.lifeboard.app.platform.AndroidSkinInjector
import com.lifeboard.app.platform.AppForegroundGate
import com.lifeboard.app.rust.RustCoreRuntime
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream

/** 沉浸页控制器向注册表/宿主上报的事件集合 */
interface SurfaceCallbacks {
    fun onVisibilityChanged(controller: SurfaceWebContent, visible: Boolean)
    fun onMinimized(controller: SurfaceWebContent, pluginId: String, sessionId: String, snapshot: String?)
    fun onClosed(controller: SurfaceWebContent, pluginId: String, sessionId: String)
    fun onPageLoaded(controller: SurfaceWebContent, pluginId: String, sessionId: String)
    fun onCloseRequested(controller: SurfaceWebContent, pluginId: String, sessionId: String)
    fun onPageFinished(controller: SurfaceWebContent, url: String)
    fun onFinishRequested(controller: SurfaceWebContent)
}

/**
 * 同窗口内嵌的沉浸页控制器：一个原生 WebView + 侧边控制条。
 *
 * 不再依赖独立 Activity/任务与系统转场：显隐由宿主在容器内切换，
 * 最小化保留页面实例，关闭才销毁；快照经 PixelCopy 抓取供主壳动画使用。
 */
class SurfaceWebContent(
    private val activity: Activity,
    val transient: Boolean,
    pluginIdArg: String,
    instanceIdArg: String,
    urlArg: String,
    resolutionIdArg: String,
    optionsArg: SurfaceLaunchOptions,
    sessionIdArg: String,
    private val callbacks: SurfaceCallbacks,
    surfaceIdArg: String = "",
) {
    companion object {
        /** 首页连续两次返回的判定窗口 */
        private const val ROOT_BACK_CONFIRM_MS = 2_000L
        private const val TAG = "SurfaceWebContent"
    }

    var pluginId: String = pluginIdArg
        private set
    var instanceId: String = instanceIdArg
        private set
    var sessionId: String = sessionIdArg
        private set
    /** 宿主生成的会话令牌：单调递增、销毁后不复用，用于多会话定向操作 */
    var surfaceId: String = surfaceIdArg
        private set
    var isPluginPage: Boolean = PluginWebPath.isPluginHost(hostOf(urlArg))
        private set
    var isDestroyed: Boolean = false
        private set
    var isMinimized: Boolean = false
        private set

    private var siteHost: String = hostOf(urlArg)
    private var options: SurfaceLaunchOptions = optionsArg
    private var resolutionId: String = resolutionIdArg
    private var backBehavior: String =
        options.backBehavior.takeIf { it == "close" } ?: "minimize"
    private var loadedUrl: String = ""
    private var started = false
    private var closedNotified = false
    private var closeRequested = false
    private var lastRootBackAt = 0L
    private var networkToken = 0L
    private var jsonHostAttached = false
    private var nativeHostAttached = false

    private val isDark: Boolean
        get() = (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val navigation = SurfaceNavigation()
    private val closeHandler = Handler(Looper.getMainLooper())
    private val closeFallback = Runnable {
        if (!isDestroyed) callbacks.onFinishRequested(this)
    }
    private lateinit var view: FrameLayout
    private lateinit var webView: WebView
    private lateinit var controls: SurfaceWebControls
    private lateinit var pageIo: SurfacePageIo
    private lateinit var pageBridge: SurfacePageBridge
    private var skinInjector: AndroidSkinInjector? = null

    /** 挂到宿主容器里的根视图 */
    val rootView: FrameLayout get() = view

    init {
        build()
    }

    private fun build() {
        val pageBackground = if (isDark) Color.parseColor("#0B0B0C") else Color.WHITE
        view = FrameLayout(activity).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(pageBackground)
        }
        webView = WebView(activity).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(pageBackground)
            with(settings) {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                cacheMode = WebSettings.LOAD_DEFAULT
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                // UA 用系统默认值：与 sec-ch-ua 客户端提示保持一致
            }
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    // 沉浸页不提供摄像头/麦克风/定位能力，一律拒绝
                    request.deny()
                }
            }
            webViewClient = SurfaceWebClient(
                overrideNavigation = { overrideNavigation(it) },
                allowLocalEchCertificate = { allowLocalEchCertificate(it) },
                onPageFinishedCallback = { url ->
                    if (isPluginPage) pageBridge.sendInit()
                    callbacks.onPageFinished(this@SurfaceWebContent, url)
                    if (pluginId.isNotEmpty() &&
                        (url.startsWith("http://") || url.startsWith("https://"))
                    ) {
                        callbacks.onPageLoaded(this@SurfaceWebContent, pluginId, sessionId)
                    }
                },
            )
        }
        pageIo = SurfacePageIo(webView, { siteHost }, scope)
        pageBridge = SurfacePageBridge(scope, { pluginId }, { instanceId }) { message ->
            deliverToPage(message)
        }
        applyMultiProfile()
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, true)
        }
        skinInjector = AndroidSkinInjector(webView)
        syncJavascriptInterfaces()
        view.addView(webView)
        controls = SurfaceWebControls(
            context = activity,
            dark = isDark,
            onRefresh = { webView.reload() },
            onMinimize = { minimize() },
            onClose = { requestClose() },
        )
        view.addView(controls.view)
        applySafeAreaInsets()
    }

    private fun applyMultiProfile() {
        val supported = runCatching {
            WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)
        }.getOrDefault(false)
        if (!supported) {
            Log.w(TAG, "当前 WebView 不支持 MULTI_PROFILE，退回共享默认 Profile")
            return
        }
        runCatching { WebViewCompat.setProfile(webView, options.profileName) }
            .onFailure { Log.w(TAG, "设置沉浸页 Profile 失败：${it.message}") }
    }

    /** 按页面类型同步桥接口：外站只拿取数通道，包内页只拿原生桥 */
    private fun syncJavascriptInterfaces() {
        if (!jsonHostAttached && !isPluginPage) {
            webView.addJavascriptInterface(pageIo.jsonFetchHost, SurfacePageIo.JSON_FETCH_HOST)
            jsonHostAttached = true
        } else if (jsonHostAttached && isPluginPage) {
            webView.removeJavascriptInterface(SurfacePageIo.JSON_FETCH_HOST)
            jsonHostAttached = false
        }
        if (!nativeHostAttached && isPluginPage) {
            webView.addJavascriptInterface(pageBridge.nativeHost, SurfacePageBridge.NATIVE_HOST)
            nativeHostAttached = true
        } else if (nativeHostAttached && !isPluginPage) {
            webView.removeJavascriptInterface(SurfacePageBridge.NATIVE_HOST)
            nativeHostAttached = false
        }
    }

    private fun applySafeAreaInsets() {
        ViewCompat.setOnApplyWindowInsetsListener(view) { target, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            target.updatePadding(left = bars.left, top = bars.top, right = bars.right, bottom = bars.bottom)
            insets
        }
        ViewCompat.requestApplyInsets(view)
    }

    /** 挂到宿主后可开始加载；瞬态取数页不通知可见性、不抢焦点 */
    fun start() {
        if (started || isDestroyed) return
        started = true
        if (!transient) {
            show()
            callbacks.onVisibilityChanged(this, true)
            view.post { ViewCompat.requestApplyInsets(view) }
        }
        loadWithSkin(resolutionId, url = currentUrl())
    }

    private var targetUrl: String = urlArg

    private fun currentUrl(): String = targetUrl

    fun isVisible(): Boolean = !isDestroyed && !isMinimized && view.visibility == View.VISIBLE

    /** 恢复显示：重新应用网络环境，通知宿主归还焦点 */
    fun show() {
        if (isDestroyed) return
        val wasMinimized = isMinimized || view.visibility != View.VISIBLE
        isMinimized = false
        if (view.visibility != View.VISIBLE) view.visibility = View.VISIBLE
        // 多会话切换时把目标视图提到最上层，旧前台在抓图后自行隐藏
        if (::view.isInitialized) view.bringToFront()
        if (wasMinimized) {
            reapplyNetwork()
            callbacks.onVisibilityChanged(this, true)
        }
        view.post { if (!isDestroyed) webView.requestFocus() }
    }

    /** 复用当前控制器：同地址只恢复显示，不同地址/身份按旧语义重新加载 */
    fun reuse(
        pluginIdArg: String,
        instanceIdArg: String,
        url: String,
        resolutionIdArg: String,
        optionsArg: SurfaceLaunchOptions,
        sessionIdArg: String,
    ): Boolean {
        if (isDestroyed) return false
        sessionId = sessionIdArg
        options = optionsArg
        resolutionId = resolutionIdArg
        val sameTarget = url == loadedUrl &&
            pluginIdArg == pluginId && instanceIdArg == instanceId
        if (sameTarget) {
            show()
            return true
        }
        pluginId = pluginIdArg
        instanceId = instanceIdArg
        siteHost = hostOf(url)
        targetUrl = url
        backBehavior = options.backBehavior.takeIf { it == "close" } ?: "minimize"
        val nextPlugin = PluginWebPath.isPluginHost(siteHost)
        if (nextPlugin != isPluginPage) {
            isPluginPage = nextPlugin
            syncJavascriptInterfaces()
        }
        lastRootBackAt = 0L
        show()
        loadWithSkin(resolutionIdArg, url)
        return true
    }

    /**
     * 先应用皮肤再导航；文档 start 脚本必须在 loadUrl 之前注册。
     * 网络环境应用完成后再导航，避免首个请求走错代理。
     */
    private fun loadWithSkin(resolutionIdValue: String, url: String) {
        loadedUrl = url
        navigation.navigate(SurfaceTarget(pluginId, instanceId, url)) {
            scope.launch {
                if (resolutionIdValue.isNotEmpty()) {
                    withContext(Dispatchers.IO) { runCatching { applySkin(resolutionIdValue) } }
                }
                if (isDestroyed) return@launch
                reapplyNetwork { ok ->
                    if (isDestroyed) return@reapplyNetwork
                    if (ok) webView.loadUrl(url) else callbacks.onFinishRequested(this@SurfaceWebContent)
                }
            }
        }
    }

    private fun reapplyNetwork(onDone: ((Boolean) -> Unit)? = null) {
        SurfaceNetworkCoordinator.release(networkToken)
        networkToken = 0
        if (transient && activity.isFinishing) {
            onDone?.invoke(false)
            return
        }
        val token = SurfaceNetworkCoordinator.apply(
            activity.applicationContext,
            options,
        ) { ok -> onDone?.invoke(ok) }
        networkToken = token
    }

    /** 只读校验 + 读包内资源 + 注册 document-start；任何一步失败都按无皮肤打开 */
    private suspend fun applySkin(resolutionIdValue: String) {
        if (!RustCoreRuntime.available) return
        val envelope = RustCoreRuntime.call(
            "surface.skin.plan",
            buildJsonObject { put("resolutionId", resolutionIdValue) }.toString(),
        ) ?: return
        val plan = (runCatching { Json.parseToJsonElement(envelope) }.getOrNull() as? JsonObject)
            ?.get("result") as? JsonObject ?: return
        if ((plan["state"] as? JsonPrimitive)?.contentOrNull != "ready") return
        val origin = (plan["origin"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val digest = (plan["skinDeclarationDigest"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val owner = (plan["pluginId"] as? JsonPrimitive)?.contentOrNull ?: pluginId
        val assets = SurfaceSkinRuntime.backend?.surfaceSkin(owner) ?: return
        if (origin.isEmpty() || assets.digest != digest) return
        withContext(Dispatchers.Main) {
            skinInjector?.activate(resolutionIdValue, origin, assets.script, assets.style)
        }
    }

    /**
     * 最小化：保留 WebView 页面与会话，抓一张当前页面缩略图随事件带回主壳。
     */
    fun minimize(): Boolean {
        if (isDestroyed || isMinimized) return false
        isMinimized = true
        controls.hide()
        val handleWasVisible = controls.beginCapture()
        val finish = { snapshot: String? ->
            if (isDestroyed) {
                true
            } else {
                controls.endCapture(handleWasVisible)
                view.visibility = View.GONE
                SurfaceNetworkCoordinator.release(networkToken)
                networkToken = 0
                callbacks.onVisibilityChanged(this, false)
                callbacks.onMinimized(this, pluginId, sessionId, snapshot)
                true
            }
        }
        view.postDelayed({
            SurfaceSnapshot.capture(activity, view) { snapshot -> finish(snapshot) }
        }, 48L)
        return true
    }

    /**
     * 用户主动关闭：先通知前端做退出前同步，宽限后再真正销毁。
     */
    private fun requestClose() {
        if (closeRequested || isDestroyed) return
        if (pluginId.isEmpty()) {
            callbacks.onFinishRequested(this)
            return
        }
        closeRequested = true
        callbacks.onCloseRequested(this, pluginId, sessionId)
        closeHandler.removeCallbacks(closeFallback)
        closeHandler.postDelayed(closeFallback, 1600L)
    }

    /** 返回手势：先退网页历史；首页 2 秒内连续两次才最小化/关闭 */
    fun handleBack(): Boolean {
        if (isDestroyed || isMinimized) return false
        if (webView.canGoBack()) {
            lastRootBackAt = 0L
            webView.goBack()
            return true
        }
        val now = SystemClock.uptimeMillis()
        if (lastRootBackAt > 0L && now - lastRootBackAt <= ROOT_BACK_CONFIRM_MS) {
            lastRootBackAt = 0L
            if (backBehavior == "close") requestClose() else minimize()
            return true
        }
        lastRootBackAt = now
        val hint = if (backBehavior == "close") "再按一次返回将关闭沉浸页" else "再按一次返回将最小化到应用"
        Toast.makeText(activity, hint, Toast.LENGTH_SHORT).show()
        return true
    }

    fun readPage(spec: JsonObject, callback: (String) -> Unit) = pageIo.readPage(spec, callback)

    fun runJsonFetch(url: String, callback: (String) -> Unit) =
        pageIo.runJsonFetch(url, callback)

    fun decodeJsonFetch(raw: String): String = SurfacePageIo.decodeJsonFetch(raw)

    fun deliverHostEvent(event: String, payload: JsonElement?) {
        if (isDestroyed || !isPluginPage) return
        pageBridge.deliverEvent(event, payload)
    }

    private fun deliverToPage(messageJson: String) {
        if (isDestroyed) return
        val literal = Json.encodeToString(String.serializer(), messageJson)
        webView.post {
            if (!isDestroyed) {
                webView.evaluateJavascript(
                    "window.__lbLifeboardDeliver&&window.__lbLifeboardDeliver($literal)",
                    null,
                )
            }
        }
    }

    private fun allowLocalEchCertificate(error: SslError): Boolean {
        val leaf = error.certificate?.x509Certificate ?: return false
        val host = error.url?.let(Uri::parse)?.host ?: return false
        return SurfaceNetworkCoordinator.verifyLeaf(leaf.encoded, host)
    }

    /** 目标站点及子域留在容器内；其余 http(s) 交给系统浏览器 */
    private fun overrideNavigation(uri: Uri): Boolean {
        val host = uri.host?.lowercase()?.trimEnd('.')
        if (host != null && (host == siteHost || host.endsWith(".$siteHost"))) {
            return false
        }
        openExternally(uri)
        return true
    }

    private fun openExternally(uri: Uri) {
        val scheme = uri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") return
        runCatching { activity.startActivity(Intent(Intent.ACTION_VIEW, uri)) }
    }

    fun onHostStart() {
        if (!isDestroyed) webView.resumeTimers()
    }

    fun onHostStop() {
        if (!isDestroyed && AppForegroundGate.startedCount() <= 1) webView.pauseTimers()
    }

    fun onHostResume() {
        if (!isDestroyed && !isMinimized) webView.onResume()
    }

    fun onHostPause() {
        if (isDestroyed) return
        // 最小化只把页面留在后台：不暂停 WebView，退出前同步仍可在页面里取数
        if (!isMinimized) webView.onPause()
        runCatching { CookieManager.getInstance().flush() }
    }

    fun destroy() {
        if (isDestroyed) return
        isDestroyed = true
        closeHandler.removeCallbacks(closeFallback)
        SurfaceNetworkCoordinator.release(networkToken)
        networkToken = 0
        if (::controls.isInitialized) controls.destroy()
        skinInjector?.clearAll()
        skinInjector = null
        scope.cancel()
        if (::pageIo.isInitialized) pageIo.failPending("页面已关闭，取数中断")
        if (::webView.isInitialized) {
            runCatching { webView.removeJavascriptInterface(SurfacePageIo.JSON_FETCH_HOST) }
            runCatching { webView.removeJavascriptInterface(SurfacePageBridge.NATIVE_HOST) }
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.stopLoading()
            webView.destroy()
        }
        if (::view.isInitialized) (view.parent as? ViewGroup)?.removeView(view)
        if (!closedNotified && pluginId.isNotEmpty() && !transient) {
            closedNotified = true
            callbacks.onClosed(this, pluginId, sessionId)
        }
    }

    private fun hostOf(url: String): String =
        Uri.parse(url).host?.lowercase()?.trimEnd('.') ?: ""
}
