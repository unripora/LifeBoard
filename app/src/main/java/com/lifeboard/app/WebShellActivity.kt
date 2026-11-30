package com.lifeboard.app

import android.annotation.SuppressLint
import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.lifecycleScope
import com.lifeboard.app.platform.AndroidAppIconProvider
import com.lifeboard.app.platform.AndroidTextFileExporter
import com.lifeboard.server.platform.AndroidNotifier
import com.lifeboard.server.platform.AndroidPlatformDependencies
import com.lifeboard.shared.bridge.ApplicationBridge
import com.lifeboard.shared.bridge.BridgeContract
import com.lifeboard.shared.bridge.BridgeJson
import com.lifeboard.shared.plugin.fs.AndroidPluginFileSystem
import com.lifeboard.shared.plugin.web.SharedPluginWebBackend
import com.lifeboard.shared.proxy.PluginProxyServer
import com.lifeboard.shared.proxy.PluginProxyStore
import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.web.WebAssetPath
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.io.File

/**
 * 安卓 Web 外壳（M3）：一个 `WebView` 承载全部界面。
 *
 * ## 资源从哪来
 *
 * `web/dist` 由 Gradle 拷进 `assets/web/`，通过拦截 `https://appassets.lifeboard.local/...`
 * 返回（而不是 `file://`）：`file://` 下 ES 模块被当作跨域直接拒绝，Vite 产物是
 * `<script type="module">`，用文件协议必然白屏。用 https 源还顺带拿到安全上下文
 * （`localStorage`、`crypto` 等按预期可用）。
 *
 * ## 为什么不用 `WebViewAssetLoader`
 *
 * 那要多引一份 `androidx.webkit`；这里只有「从 assets 读静态文件」一件事，
 * 二十行拦截就能做完，MIME 还能与桌面壳共用 [WebAssetPath] 的同一张表。
 *
 * ## 开关
 *
 * `ui_shell` 偏好（默认 `web`）。[MainActivity] 启动时读取：选 Web 才转跳本
 * Activity，选 Compose 则完全不装配 Web 壳。设置页可切，下次启动生效。
 */
class WebShellActivity : ComponentActivity() {

    private var webView: WebView? = null
    private var bridge: ApplicationBridge? = null

    /**
     * 通知点击要求跳转的路由（M9）。
     *
     * 点击发生在 Activity 层，而 WebView 可能还没加载完，直接 `evaluateJavascript`
     * 会丢。先存这里，`onPageFinished` 后再推；页面已就绪时立即推。
     */
    private var pendingRoute: String? = null
    private var pageReady = false

    /** 文件选择器回调挂点：`registerForActivityResult` 必须在 RESUMED 之前注册 */
    private var pendingPickCallback: ((Uri?) -> Unit)? = null

    private val pickDocument =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            val callback = pendingPickCallback
            pendingPickCallback = null
            callback?.invoke(uri)
        }

    /** 通知权限申请结果；系统会写回权限表，这里无需额外处理（M9） */
    private val requestNotification =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // M10：记录本次进程实际运行的壳，供通知 PendingIntent 选择目标 Activity
        ActiveShell.kind = ActiveShell.WEB

        // Android 13+ 不运行时申请的话所有提醒都发不出去，而界面上看起来一切正常。
        // Web 壳同样要申请：它与 Compose 壳共用同一套提醒链路（M9）
        ensureNotificationPermission()

        // 与 Compose 壳用同一份装配。必须走 forActivity：forProcess 会把文件选择器、
        // 应用图标与日志导出都换成「不可用」，页面上会表现为安装插件没反应、
        // 关于页没有图标、日志页没有导出按钮
        val deps = AndroidPlatformDependencies.forActivity(
            context = this,
            launcher = { mimeTypes, onResult ->
                pendingPickCallback = onResult
                pickDocument.launch(mimeTypes)
            },
            appIcon = AndroidAppIconProvider(this),
            textExporter = AndroidTextFileExporter(this),
        )
        val fileSystem = AndroidPluginFileSystem(filesDir)
        // 插件通知（`plugin:<id>`）点击后直达详情页（M9）。与 Compose 壳注册
        // 的是同一个契约方法；「打开哪个页面」仍由这个回调决定
        (deps.notifier as? AndroidNotifier)?.setOnNotificationClick { payload ->
            handleNotificationPayload(payload)
        }
        // 冷启动时通知带来的 payload：onCreate 之后没有 onNewIntent，必须这里读
        handleNotificationIntent(intent)
        // 代理配置放 filesDir：随应用卸载清除；插件包根目录只放包
        val proxyStore = PluginProxyStore(File(filesDir, "plugin-proxy.json"))
        val webBackend = SharedPluginWebBackend(
            plugins = deps.plugins,
            fileSystem = fileSystem,
            allowlistOverride = proxyStore::allowlistOverride,
        )
        val services = ApplicationServices(
            settings = deps.settings,
            info = deps.appInfo,
            dashboardStore = deps.dashboardStore,
            pluginHost = deps.plugins,
            panelScope = deps.panelScope,
            sourceHealth = deps.sourceHealth,
            appLabelResolver = { key -> deps.appCatalog.label(key) },
            widgets = deps.pluginWidgets,
            filePicker = deps.filePicker,
            pluginInvoker = deps.pluginInvoker,
            pluginDetailStore = deps.pluginDetailStore,
            collection = deps.collection,
            capture = deps.capture,
            appIcon = deps.appIcon,
            textExporter = deps.textExporter,
            logStore = deps.logStore,
            // 网页入口按插件包读取；与插件仓储共用同一 filesDir
            web = webBackend,
            // 系统能力自检（M9）
            nativeStatus = deps.nativeStatus,
            // 规则页（S3）
            ruleStore = deps.ruleStore,
            rulesBackend = deps.rules,
            appCatalog = deps.appCatalog,
            // 趋势页（S4）：使用情况访问权的屏幕时长
            screenTime = deps.screenTime,
            // 提醒自检页（S5）
            remind = deps.remind,
        )
        val proxy = PluginProxyServer(webBackend, proxyStore)
        bridge = ApplicationBridge(services, proxy = proxy)
        // 绑定 socket 不要在 UI 线程；恢复失败只影响插件直连端口，不影响界面
        lifecycleScope.launch(Dispatchers.IO) {
            runCatching { proxy.restore() }
        }

        // 宿主事件 → 页面（M7）：与前端 `bridge.on` 对接，Activity 销毁时随 lifecycle 取消
        lifecycleScope.launch {
            bridge?.eventBus?.events?.collect { event ->
                val name = BridgeJson.encodeToString(String.serializer(), event.event)
                val payload = event.payload?.toString() ?: "null"
                runOnUiThread {
                    webView?.evaluateJavascript(
                        "window.__lifeboardEmit && window.__lifeboardEmit($name,$payload)",
                        null,
                    )
                }
            }
        }

        if (BuildConfig.DEBUG) {
            // 允许 chrome://inspect 调试 WebView；release 不开
            WebView.setWebContentsDebuggingEnabled(true)
        }

        val web = WebView(this)
        webView = web
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            // 只走拦截，不给任何本地文件访问权限
            allowFileAccess = false
            allowContentAccess = false
            // 界面里可能有需要点击才播的提示音，不强制二次手势
            mediaPlaybackRequiresUserGesture = false
        }
        web.addJavascriptInterface(JsBridge(), "lifeboardNative")
        web.webViewClient = AssetClient()

        // targetSdk 35+ 强制 edge-to-edge：不补系统栏内边距的话，顶部标题会被状态栏压住、
        // 底部导航会压在手势条上。内边距必须加在父容器上——WebView 自己会忽略 padding，
        // 直接在它身上 setPadding 内容位置不会变
        val container = FrameLayout(this)
        container.addView(
            web,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        ViewCompat.setOnApplyWindowInsetsListener(container) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(container)

        // 返回键先退 Web 历史，退到底再交给系统（回桌面/上一个 Activity）
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    val view = webView
                    if (view != null && view.canGoBack()) {
                        view.goBack()
                    } else {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                    }
                }
            },
        )

        web.loadUrl(START_URL)
    }

    /**
     * Activity 已在前台时用户点了通知（M9）。
     *
     * `FLAG_ACTIVITY_SINGLE_TOP` 会让这种情况走这里而不是 `onCreate`，
     * 两处都要读，否则「应用开着时点通知」没有任何反馈。
     */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleNotificationIntent(intent)
    }

    /** 把通知点击带来的 payload 转成前端路由 */
    private fun handleNotificationIntent(intent: Intent?) {
        val payload = intent?.getStringExtra(AndroidNotifier.EXTRA_PAYLOAD) ?: return
        handleNotificationPayload(payload)
        // 取完清掉，避免 Activity 重建时重复派发同一次点击
        intent.removeExtra(AndroidNotifier.EXTRA_PAYLOAD)
    }

    /**
     * 插件通知直达插件详情；其它提醒保持原语义（系统已把界面拉到前台）。
     *
     * 与 Compose 壳的 `pendingPluginDetailId` 同一口径：只认 `plugin:` 前缀。
     */
    private fun handleNotificationPayload(payload: String?) {
        val pluginId = payload
            ?.takeIf { it.startsWith(PLUGIN_PAYLOAD_PREFIX) }
            ?.removePrefix(PLUGIN_PAYLOAD_PREFIX)
            ?.takeIf { it.isNotBlank() }
            ?: return
        navigateTo("/plugins/$pluginId")
    }

    /** 页面就绪就直接推；否则记下来等 `onPageFinished` */
    private fun navigateTo(route: String) {
        pendingRoute = route
        if (pageReady) flushPendingRoute()
    }

    private fun flushPendingRoute() {
        val route = pendingRoute ?: return
        pendingRoute = null
        val view = webView ?: return
        val payload = buildJsonObject { put("route", JsonPrimitive(route)) }.toString()
        val nameLiteral = BridgeJson.encodeToString(
            String.serializer(),
            BridgeContract.EVENT_APP_NAVIGATE,
        )
        val payloadLiteral = BridgeJson.encodeToString(String.serializer(), payload)
        view.evaluateJavascript(
            "window.__lifeboardEmit && window.__lifeboardEmit($nameLiteral,$payloadLiteral)",
            null,
        )
    }

    private fun ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) requestNotification.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    override fun onPause() {
        webView?.onPause()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        webView?.onResume()
    }

    override fun onDestroy() {
        // 先停代理再销毁 WebView：端口线程可能正在等插件 fetch 返回
        runCatching { bridge?.proxy?.stop() }
        // 先摘掉 JS 接口再销毁：晚于 destroy 摘会有一小段时间
        // 页面还能回调到已结束的 Activity
        webView?.let {
            it.removeJavascriptInterface(JS_OBJECT)
            it.destroy()
        }
        webView = null
        super.onDestroy()
    }

    /**
     * 暴露给前端的桥对象。
     *
     * 只有 `call`：返回值通过 `window.__lifeboardResolve(id, response)` 异步送回
     * （`@JavascriptInterface` 方法跑在 WebView 的 JavaBridge 线程上，
     * 又因为业务是挂起函数，不能同步返回）。
     */
    private inner class JsBridge {

        @JavascriptInterface
        fun call(id: String, method: String, paramsJson: String?) {
            val application = bridge ?: return
            val scope = lifecycleScope
            scope.launch {
                val params = parseParams(paramsJson)
                val response = application.handle(method, params)
                withContext(Dispatchers.Main) {
                    deliver(id, response)
                }
            }
        }

        private fun parseParams(json: String?): JsonElement? {
            if (json.isNullOrBlank() || json == "null") return null
            return runCatching { BridgeJson.parseToJsonElement(json) }.getOrNull()
        }

        /** 用 JSON 字符串字面量拼 JS，避免引号/换行把脚本拼坏 */
        private fun deliver(id: String, response: String) {
            val view = webView ?: return
            val idLiteral = BridgeJson.encodeToString(String.serializer(), id)
            val responseLiteral = BridgeJson.encodeToString(String.serializer(), response)
            view.evaluateJavascript(
                "window.__lifeboardResolve($idLiteral,$responseLiteral)",
                null,
            )
        }
    }

    /**
     * 把 `https://appassets.lifeboard.local/...` 映射到 `assets/web/...`。
     *
     * 只处理这个 host，其它请求（比如插件自己发起的）原样放行。
     */
    private inner class AssetClient : WebViewClient() {

        override fun onPageFinished(view: WebView?, url: String?) {
            super.onPageFinished(view, url)
            // 入口页加载完，前端桥已注入，可以安全地推待处理的跳转（M9）
            if (url?.contains("/index.html") == true) {
                pageReady = true
                flushPendingRoute()
            }
        }

        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest,
        ): WebResourceResponse? {
            val url = request.url
            if (url.host != HOST) return null

            val path = WebAssetPath.normalizePath(url.toString())
            if (path.contains("..")) return notFound(path)

            return try {
                val stream = assets.open("web$path")
                WebResourceResponse(
                    WebAssetPath.bareMime(path),
                    if (WebAssetPath.isText(path)) "utf-8" else null,
                    200,
                    "OK",
                    mapOf("Cache-Control" to "no-cache"),
                    stream,
                )
            } catch (e: Exception) {
                // 入口缺失说明前端没构建过：给一页指引，而不是白屏
                if (path == "/index.html") {
                    WebResourceResponse(
                        "text/html",
                        "utf-8",
                        200,
                        "OK",
                        emptyMap(),
                        WebAssetPath.missingBundleHtml().inputStream(),
                    )
                } else {
                    notFound(path)
                }
            }
        }

        private fun notFound(path: String): WebResourceResponse = WebResourceResponse(
            "text/plain",
            "utf-8",
            404,
            "Not Found",
            emptyMap(),
            "Not Found: $path".byteInputStream(),
        )
    }

    private companion object {
        /** 与桌面壳 `lifeboard://app` 对应的安卓侧源，仅本地拦截，不联网 */
        const val HOST = "appassets.lifeboard.local"
        const val START_URL = "https://$HOST/index.html"
        const val JS_OBJECT = "lifeboardNative"

        /** 插件通知 payload 前缀，与 `JsPluginContextBridge` 的 `plugin:<id>` 对应 */
        const val PLUGIN_PAYLOAD_PREFIX = "plugin:"
    }
}
