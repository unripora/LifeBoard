package com.lifeboard.app.web

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.updatePadding
import com.lifeboard.app.R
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
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/**
 * 独立站点沉浸页（阶段 1）。
 *
 * ## 为什么必须独立 Activity
 *
 * 第三方站点普遍返回 `X-Frame-Options` / `CSP frame-ancestors`，主 WebView 里的
 * iframe 会被浏览器直接拒绝（`net::ERR_BLOCKED_BY_RESPONSE`）。只有顶层导航
 * 的独立 WebView 才能加载，本界面就是那个容器。
 *
 * ## 与 iframe Surface 的关系
 *
 * 状态机、授权与地址解析仍在 Web 层（`store/surface.ts`）；本界面只做四件事：
 * 加载 URL、承载登录/Cookie、提供返回与关闭、跟随系统明暗。
 * 包内页面的 JS 桥暂不在本容器注册——桥重建是阶段 3 的工作。
 *
 * ## 导航边界
 *
 * 只有初始站点及其子域留在容器内；其余 http(s) 一律交给系统浏览器，
 * 避免站点把一个无关页面铺进沉浸层。非 http(s) 协议直接丢弃。
 *
 * ## Cookie
 *
 * 使用 WebView 默认 CookieStore：登录态随应用重启保留，
 * 与 `WebChallengeActivity` 过盾拿到的 `cf_clearance` 同源同存储。
 */
open class SiteSurfaceActivity : Activity() {

    companion object {
        const val EXTRA_URL = "site.url"
        const val EXTRA_PLUGIN_ID = "site.pluginId"
        const val EXTRA_INSTANCE_ID = "site.instanceId"
        const val EXTRA_RESOLUTION_ID = "site.resolutionId"

        /** 包内页页原生桥在 JS 侧的名字 */
        const val NATIVE_HOST = "__lbNativeHost"

        /** 外站页取数通道在 JS 侧的名字（只用于回传同源 GET 的结果） */
        const val JSON_FETCH_HOST = "__lbJsonFetchHost"

        /** 沉浸页允许调用的方法；与 `plugin-iframe/protocol.ts` 对齐（不含扫码/媒体） */
        private val PLUGIN_PAGE_METHODS = setOf("plugin.action", "plugin.session.submit", "http.fetch")

        /** 页面读取限流：每分钟最多 30 次 */
        private const val READ_LIMIT_PER_MINUTE = 30

        /** 单次读取结果上限，超限直接报错而不是截断成半截 JSON */
        private const val READ_MAX_BYTES = 64 * 1024

        /** 同源 GET 限流：每分钟最多 30 次，与 DOM 读取共用一套配额 */
        private const val JSON_LIMIT_PER_MINUTE = 30

        /** 同源 GET 响应上限，超限报错而不是截断成半截 JSON */
        private const val JSON_MAX_BYTES = 512 * 1024

        /** 同源 GET 超时：超过即报错，插件据此回退 */
        private const val JSON_TIMEOUT_MS = 15_000L

        private val readStamps = java.util.ArrayDeque<Long>()

        /**
         * 宿主读取当前站点页面的结构化信息（阶段 4）。
         *
         * 只接受**声明式规格**（选择器 + 字段映射），脚本由宿主生成；只读、
         * 按分钟限流、结果限 64 KB。返回 false 表示没有可用容器、目标不是外站，
         * 或已触发限流——调用方据此回明确错误。
         *
         * @param expectPluginId 非空时要求当前容器属于该插件（插件侧 `ctx.surface.read`
         *   用它防越权：A 插件不能读 B 插件打开的页面）。宿主自身的桥调用传 null。
         */
        fun readActive(
            spec: JsonObject,
            expectPluginId: String? = null,
            callback: (String) -> Unit,
        ): Boolean {
            val activity = current?.get() ?: return false
            if (activity.pluginPage) return false
            if (expectPluginId != null && activity.pluginId != expectPluginId) return false
            val now = System.currentTimeMillis()
            synchronized(readStamps) {
                while (readStamps.isNotEmpty() && now - readStamps.first > 60_000) {
                    readStamps.removeFirst()
                }
                if (readStamps.size >= READ_LIMIT_PER_MINUTE) return false
                readStamps.addLast(now)
            }
            activity.readPage(spec, callback)
            return true
        }

        /**
         * 在沉浸页里发起**同源 GET** 取 JSON。
         *
         * ## 为什么走沉浸页而不是 `ctx.http`
         *
         * Cloudflare 这类防线拦的是「机器客户端指纹」：宿主进程直连的 HTTP 请求
         * 一看就不是浏览器，直接 403。而 WebView 顶层导航发出的同源 fetch 带着
         * 真实指纹与站点自己的 `cf_clearance`，站点会正常返回。
         *
         * ## 容器从哪来
         *
         * 优先复用**当前打开的、属于该插件的**沉浸页（用户已登录，Cookie 齐全）；
         * 没有打开时静默拉起一个，取完即关（`transient`），移到后台不打扰用户。
         * 页面就绪要时间，因此拉起路径有独立的启动超时。
         *
         * ## 约束
         *
         * 只允许 GET、只允许 manifest `httpAllowlist` 内的 origin（由调用方校验后
         * 传入）、限流 30 次/分钟、响应 ≤512 KB、15 秒超时。
         *
         * @param url 完整地址；origin 已在 [SurfaceJsonChannel] 校验过
         * @param expectPluginId 容器归属校验
         * @param callback 宿主信封 `{"ok":true,"data":<json>}` 或 `{"ok":false,"error":"..."}`
         */
        fun fetchJson(
            url: String,
            expectPluginId: String,
            callback: (String) -> Unit,
        ) = fetchJsonWithOptions(url, expectPluginId, null, callback)

        fun fetchJsonWithOptions(
            url: String,
            expectPluginId: String,
            options: SurfaceLaunchOptions?,
            callback: (String) -> Unit,
        ) {
            val now = System.currentTimeMillis()
            synchronized(readStamps) {
                while (readStamps.isNotEmpty() && now - readStamps.first > 60_000) {
                    readStamps.removeFirst()
                }
                if (readStamps.size >= JSON_LIMIT_PER_MINUTE) {
                    callback("""{"ok":false,"error":"页面取数过于频繁，请稍后再试"}""")
                    return
                }
                readStamps.addLast(now)
            }
            val activity = current?.get()
            if (activity != null && !activity.pluginPage && activity.pluginId == expectPluginId) {
                activity.runJsonFetch(url) { raw -> callback(activity.decodeJsonFetch(raw)) }
                return
            }
            // 没有可复用的容器：静默拉起一个专用页面，就绪后取数，取完关闭。
            // 已有一个属于本插件、但还停在首页的静默容器时不再重复拉起，
            // 等它加载完由 drainJsonRequests 统一消费（连发多次请求也能一起处理）。
            transientRequests += PendingJsonFetch(url, expectPluginId, callback)
            if (transientRequests.any { it.pluginId == expectPluginId } &&
                pendingBoots.contains(expectPluginId)
            ) {
                return
            }
            val context = appContext
            if (context == null) {
                transientRequests.removeAll { it.pluginId == expectPluginId && it.callback === callback }
                callback("""{"ok":false,"error":"宿主界面尚未就绪"}""")
                return
            }
            pendingBoots += expectPluginId
            val ok = launch(
                context,
                expectPluginId,
                "",
                "https://${Uri.parse(url).host}",
                options = options,
                target = RemoteSiteSurfaceActivity::class.java,
            )
            if (!ok) {
                pendingBoots -= expectPluginId
                transientRequests.removeAll { it.pluginId == expectPluginId }
                callback("""{"ok":false,"error":"无法打开页面取数"}""")
            }
        }

        /** 正在静默拉起中的插件，防止同插件并发请求重复开页面 */
        private val pendingBoots = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

        /** 容器销毁前把未完成的取数请求收敛成失败，避免插件 Promise 悬空 */
        internal fun failPendingJsonRequests(reason: String) {
            val snapshot = transientRequests.toList()
                .filter { !it.done.get() }
            transientRequests.clear()
            pendingBoots.clear()
            snapshot.forEach { it.callback("""{"ok":false,"error":"$reason"}""") }
        }

        /** 进程级的 Application Context，供后台静默拉起容器 */
        @Volatile
        private var appContext: Context? = null

        /** 等待静默容器就绪的取数请求 */
        private class PendingJsonFetch(
            val url: String,
            val pluginId: String,
            val callback: (String) -> Unit,
        ) {
            /** 已经回过结果，销毁兜底时跳过 */
            val done = java.util.concurrent.atomic.AtomicBoolean(false)
        }

        private val transientRequests = java.util.concurrent.CopyOnWriteArrayList<PendingJsonFetch>()

        /** 由容器在页面加载完成后调用：消费属于它的取数请求 */
        internal fun drainJsonRequests(activity: SiteSurfaceActivity) {
            val id = activity.pluginId
            pendingBoots -= id
            val snapshot = transientRequests.toList()
            snapshot.forEach { request ->
                if (request.pluginId == id && !request.done.get()) {
                    transientRequests.remove(request)
                    activity.runJsonFetch(request.url) { raw ->
                        val result = activity.decodeJsonFetch(raw)
                        // 静默拉起的一次性页面：取完即关，避免留在后台
                        if (!activity.isFinishing) activity.finish()
                        if (request.done.compareAndSet(false, true)) request.callback(result)
                    }
                }
            }
        }

        private const val CORE_UNAVAILABLE =
            "{\"ok\":false,\"error\":{\"code\":\"CORE_UNAVAILABLE\",\"message\":\"Rust 核心不可用\"}}"

        /** 地址长度上限：正常站点地址远小于此，超长视为异常输入 */
        private const val MAX_URL_LENGTH = 2048

        /** 只接受 http(s) 且带合法主机；宿主不信任前端传来的其它形态 */
        fun isLoadableUrl(raw: String?): Boolean {
            val value = raw?.trim().orEmpty()
            if (value.isEmpty() || value.length > MAX_URL_LENGTH) return false
            val uri = runCatching { Uri.parse(value) }.getOrNull() ?: return false
            val scheme = uri.scheme?.lowercase() ?: return false
            if (scheme != "http" && scheme != "https") return false
            if (!uri.userInfo.isNullOrEmpty()) return false
            return !uri.host.isNullOrEmpty()
        }

        /**
         * 由宿主内部拉起；参数不合法返回 false，调用方据此回错误。
         *
         * 用 `Context` 而不是 `Activity`：桥调用发生在 WebShellActivity 的
         * lifecycleScope 里，但未来后台触发也不能依赖界面存活。
         */
        fun launch(
            context: Context,
            pluginId: String,
            instanceId: String,
            url: String,
            resolutionId: String = "",
            options: SurfaceLaunchOptions? = null,
            target: Class<out Activity> = SiteSurfaceActivity::class.java,
        ): Boolean {
            if (pluginId.isBlank() || !isLoadableUrl(url)) return false
            val intent = Intent(context, target).apply {
                putExtra(EXTRA_URL, url)
                putExtra(EXTRA_PLUGIN_ID, pluginId)
                putExtra(EXTRA_INSTANCE_ID, instanceId)
                putExtra(EXTRA_RESOLUTION_ID, resolutionId)
                options?.writeTo(this)
                if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            return runCatching { context.startActivity(intent) }.isSuccess
        }

        /** 关闭事件监听：容器销毁时通知宿主，Web 层据此收起覆盖层 */
        private val closedListeners =
            java.util.concurrent.CopyOnWriteArrayList<(String) -> Unit>()

        fun addClosedListener(listener: (pluginId: String) -> Unit): () -> Unit {
            closedListeners.add(listener)
            return { closedListeners.remove(listener) }
        }

        /** 最小化事件监听：容器销毁但应保留浮标（区别于彻底关闭） */
        private val minimizedListeners =
            java.util.concurrent.CopyOnWriteArrayList<(String) -> Unit>()

        fun addMinimizedListener(listener: (pluginId: String) -> Unit): () -> Unit {
            minimizedListeners.add(listener)
            return { minimizedListeners.remove(listener) }
        }

        internal fun dispatchClosed(pluginId: String) {
            closedListeners.forEach { listener -> runCatching { listener(pluginId) } }
        }

        internal fun dispatchMinimized(pluginId: String) {
            minimizedListeners.forEach { listener -> runCatching { listener(pluginId) } }
        }

        internal fun setAppContext(context: Context) {
            appContext = context.applicationContext
        }

        /** 当前前台容器；关闭按钮、返回键与宿主「折叠/关闭」共用同一个出口 */
        @Volatile
        private var current: java.lang.ref.WeakReference<SiteSurfaceActivity>? = null

        internal fun hasActive(): Boolean = current?.get() != null

        /** 宿主主动关闭当前容器（折叠/关闭）；没有容器时返回 false，幂等 */
        fun finishCurrent(): Boolean {
            val activity = current?.get() ?: return false
            activity.finish()
            return true
        }

        /** 折叠：收起前台页、保留会话；Android 的会话在容器内，折叠即结束页面 */
        fun minimizeCurrent(): Boolean {
            val activity = current?.get() ?: return false
            activity.minimizeToApp()
            return true
        }
    }

    private lateinit var webView: WebView
    private lateinit var handleView: FrameLayout
    private lateinit var controlsColumn: LinearLayout
    private var siteHost: String = ""
    private var pluginId: String = ""
    private var instanceId: String = ""

    /** 是否包内页（`lbplugin.localhost`）：只有包内页才注册原生桥 */
    private var pluginPage = false
    private var closedNotified = false
    private var minimizedNotified = false

    /** 悬停展开后延迟收起，避免指针从线段移到按钮的间隙里闪一下 */
    private val hideHandler = Handler(Looper.getMainLooper())
    private var hideRunnable: Runnable? = null

    /** 皮肤注入与资源读取都异步进行；随 Activity 销毁取消 */
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val navigation = SurfaceNavigation()
    protected var skinInjector: AndroidSkinInjector? = null

    /** WebView 创建前的进程级准备（子类可设置数据目录后缀）。 */
    protected open fun beforeWebViewCreated() {}

    /** WebView 已创建但尚未加载页面（子类可设置多 Profile）。 */
    protected open fun onWebViewCreated(view: WebView) {}

    /**
     * **不改写 WebView 的 UA。**
     *
     * 之前手工拼一个「Chrome」UA 来伪装浏览器，但 WebView 发出的 client hints
     * 仍是 `"Android WebView";v="143"`，UA 字符串与 hints 自相矛盾，Cloudflare
     * 直接判定为伪装客户端并返回 429。真机抓包确认后改为使用系统默认 UA：
     * 两边一致，站点看到的就是一个正常的 Android WebView。
     */

    private val isDark: Boolean
        get() = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        appContext = applicationContext
        val url = intent.getStringExtra(EXTRA_URL).orEmpty().trim()
        // 二次校验：即使调用方漏校验，这里也不加载非法地址
        if (!isLoadableUrl(url)) {
            finish()
            return
        }
        siteHost = Uri.parse(url).host?.lowercase()?.trimEnd('.') ?: ""
        if (siteHost.isEmpty()) {
            finish()
            return
        }
        pluginId = intent.getStringExtra(EXTRA_PLUGIN_ID).orEmpty()
        instanceId = intent.getStringExtra(EXTRA_INSTANCE_ID).orEmpty()
        pluginPage = PluginWebPath.isPluginHost(siteHost)
        current = java.lang.ref.WeakReference(this)
        beforeWebViewCreated()

        setupEdgeToEdge()
        setContentView(buildContentView(url))
        applySystemBarAppearance()
        applySafeAreaInsets()
        // 宿主事件 → 包内页（阶段 3.4）；外站页面不转任何事件
        PluginPageRuntime.eventSink = { event, payload ->
            if (pluginPage) {
                val message = buildJsonObject {
                    put("lbf", 1)
                    put("ch", "native")
                    put("type", "event")
                    put("event", event)
                    put("payload", payload ?: JsonNull)
                }
                deliverToPage(message.toString())
            }
        }
        loadWithSkin(url)
    }

    /** 代码构建界面：铺满的 WebView + 右上角关闭按钮 */
    private fun buildContentView(url: String): FrameLayout {
        val pageBackground = if (isDark) Color.parseColor("#0B0B0C") else Color.WHITE
        val root = FrameLayout(this).apply { setBackgroundColor(pageBackground) }

        webView = WebView(this).apply {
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
                // UA 用系统默认值：与 sec-ch-ua 客户端提示保持一致（原因见类顶部注释）
            }
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    // 沉浸页不提供摄像头/麦克风/定位能力，一律拒绝
                    request.deny()
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest,
                ): Boolean {
                    // 只拦顶层导航；子 frame 由页面自己决定，拦了会破坏嵌入内容
                    if (!request.isForMainFrame) return false
                    return overrideNavigation(request.url)
                }

                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? {
                    val uri = request.url
                    // 包内页资源：与主界面共用同一套路径/白名单/注入规则
                    if (uri.scheme == "http" && PluginWebPath.isPluginHost(uri.host)) {
                        return PluginPageServer.serve(uri.path)
                    }
                    return null
                }

                override fun onPageFinished(view: WebView, url: String) {
                    super.onPageFinished(view, url)
                    // 包内页：桥就绪后补一条 init（proxy/config 暂为 null）
                    if (pluginPage) sendInit()
                    // 静默拉起的容器：页面就绪后立即执行排队的同源取数
                    if (!pluginPage) drainJsonRequests(this@SiteSurfaceActivity)
                }

                @Deprecated("Android 7 以下没有 WebResourceRequest")
                override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean =
                    overrideNavigation(Uri.parse(url))
            }
        }
        onWebViewCreated(webView)
        // 登录态依赖 Cookie；第三方 Cookie 在跨站响应里出现，必须开启
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, true)
        }
        // 皮肤注册绑定本容器的 WebView；必须早于 loadUrl 创建
        skinInjector = AndroidSkinInjector(webView)
        // 外站页面注册**只收结果**的取数通道：插件侧 `ctx.surface.json`
        // 靠它拿回同源 GET 的响应体。它不暴露任何其它能力。
        if (!pluginPage) {
            webView.addJavascriptInterface(JsonFetchHost(), JSON_FETCH_HOST)
        }
        // 只有包内页注册桥：外站页面拿不到任何宿主能力（阶段 3.3）
        if (pluginPage) {
            webView.addJavascriptInterface(PluginPageBridge(), NATIVE_HOST)
        }
        root.addView(webView)
        root.addView(buildControls())
        return root
    }

    /**
     * 右侧贴边控制条。
     *
     * 右边**居中贴边竖着一条灰色短线**（28×56dp 热区里 4×40dp 的圆角竖条）：
     * 点击展开/收起；展开后三个圆形按钮沿竖条左侧纵向排列（刷新 → 最小化 → 关闭）。
     * 有鼠标的设备悬停在热区上直接展开，指针离开约 0.8s 后收起。
     */
    private fun buildControls(): FrameLayout {
        val overlay = FrameLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        controlsColumn = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.END
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                gravity = Gravity.END or Gravity.CENTER_VERTICAL
                // 落在竖条左侧，避免按钮压住热区
                rightMargin = dp(40)
            }
        }
        controlsColumn.addView(controlButton(R.drawable.ic_surface_refresh, "刷新页面") {
            if (::webView.isInitialized) webView.reload()
        })
        controlsColumn.addView(controlButton(R.drawable.ic_surface_minimize, "最小化到应用") {
            minimizeToApp()
        })
        controlsColumn.addView(controlButton(R.drawable.ic_surface_close, "关闭沉浸页") {
            finish()
        })
        // 指针移到按钮上时保持展开，离开后延迟收起
        controlsColumn.setOnHoverListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_HOVER_ENTER -> {
                    cancelHide()
                    true
                }
                MotionEvent.ACTION_HOVER_EXIT -> {
                    scheduleHide()
                    true
                }
                else -> false
            }
        }

        handleView = FrameLayout(this).apply {
            contentDescription = "显示沉浸页控制按钮"
            isClickable = true
            layoutParams = FrameLayout.LayoutParams(dp(28), dp(56)).apply {
                gravity = Gravity.END or Gravity.CENTER_VERTICAL
                rightMargin = 0
            }
            setOnClickListener { toggleControls() }
            setOnHoverListener { _, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_HOVER_ENTER -> {
                        cancelHide()
                        showControls()
                        true
                    }
                    MotionEvent.ACTION_HOVER_EXIT -> {
                        scheduleHide()
                        true
                    }
                    else -> false
                }
            }
        }
        // 视觉上是一条贴边灰色竖线：热区 28×56，方便手指点中
        handleView.addView(
            View(this).apply {
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dp(2).toFloat()
                    setColor(if (isDark) 0x66FFFFFF else 0x66000000)
                }
                layoutParams = FrameLayout.LayoutParams(dp(4), dp(44)).apply {
                    gravity = Gravity.END or Gravity.CENTER_VERTICAL
                    // 留 2dp：完全贴死边缘会被 WebView 的滚动条压住看不见
                    rightMargin = dp(2)
                }
            },
        )

        overlay.addView(controlsColumn)
        overlay.addView(handleView)
        return overlay
    }

    private fun controlButton(iconRes: Int, description: String, onClick: () -> Unit): ImageButton =
        ImageButton(this).apply {
            setImageResource(iconRes)
            contentDescription = description
            setBackground(circleBackground())
            val pad = dp(9)
            setPadding(pad, pad, pad, pad)
            imageTintList = ColorStateList.valueOf(
                if (isDark) Color.WHITE else Color.parseColor("#1A1A1A"),
            )
            val size = dp(40)
            layoutParams = LinearLayout.LayoutParams(size, size).apply { topMargin = dp(8) }
            setOnClickListener { onClick() }
        }

    private fun circleBackground(): GradientDrawable = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(if (isDark) 0x66000000 else 0x66FFFFFF)
    }

    private fun showControls() {
        if (::controlsColumn.isInitialized) controlsColumn.visibility = View.VISIBLE
    }

    private fun hideControls() {
        if (::controlsColumn.isInitialized) controlsColumn.visibility = View.GONE
    }

    private fun toggleControls() {
        if (controlsColumn.visibility == View.VISIBLE) hideControls() else showControls()
    }

    private fun scheduleHide() {
        cancelHide()
        val runnable = Runnable { hideControls() }
        hideRunnable = runnable
        hideHandler.postDelayed(runnable, 800L)
    }

    private fun cancelHide() {
        hideRunnable?.let { hideHandler.removeCallbacks(it) }
        hideRunnable = null
    }

    /** 最小化：回到应用并保留浮标，与「关闭」区分开 */
    private fun minimizeToApp() {
        minimizedNotified = true
        finish()
    }

    /**
     * 执行一次声明式读取。
     *
     * `waitFor` 存在时先等节点出现（最多 3s，200ms 一次），再提取；超时按空结果返回，
     * 不阻塞调用方。结果由页面里的脚本序列化成 JSON，这里只做长度与错误收敛。
     */
    private fun readPage(spec: JsonObject, callback: (String) -> Unit) {
        val script = buildReadScript(spec)
        fun run() {
            if (!::webView.isInitialized) {
                callback("{\"ok\":false,\"error\":\"READ_FAILED\"}")
                return
            }
            webView.evaluateJavascript(script) { raw ->
                val text = raw?.let { value ->
                    runCatching { Json.decodeFromString(String.serializer(), value) }.getOrNull()
                }.orEmpty()
                when {
                    text.isEmpty() -> callback("{\"ok\":false,\"error\":\"READ_FAILED\"}")
                    text.length > READ_MAX_BYTES -> callback("{\"ok\":false,\"error\":\"READ_TOO_LARGE\"}")
                    else -> callback(text)
                }
            }
        }
        val waitFor = (spec["waitFor"] as? JsonPrimitive)?.contentOrNull
        if (waitFor.isNullOrBlank()) {
            run()
            return
        }
        scope.launch {
            var waited = 0
            val literal = Json.encodeToString(String.serializer(), waitFor)
            while (waited < 3000) {
                val found = kotlinx.coroutines.CompletableDeferred<Boolean>()
                webView.evaluateJavascript(
                    "!!document.querySelector($literal)",
                ) { value -> found.complete(value == "true") }
                if (found.await()) break
                kotlinx.coroutines.delay(200)
                waited += 200
            }
            run()
        }
    }

    /**
     * 生成读取脚本。
     *
     * 属性读取限制在白名单内：`value` 之类的属性可能泄露密码框内容，
     * 一律返回 null；文本统一截断到 4096 字符，避免单字段撑爆结果。
     */
    private fun buildReadScript(spec: JsonObject): String {
        val specJson = Json.encodeToString(JsonObject.serializer(), spec)
        return """
            (function(){
              try {
                var spec = $specJson;
                var SAFE_ATTR = /^(href|src|title|alt|datetime|data-[a-z0-9_-]+)$/i;
                function pick(root, field) {
                  if (!field) return null;
                  var el = field.selector ? root.querySelector(field.selector) : root;
                  if (!el) return null;
                  if (field.attr) {
                    if (!SAFE_ATTR.test(field.attr)) return null;
                    return el.getAttribute(field.attr);
                  }
                  return String(el.innerText || el.textContent || '').trim().slice(0, 4096);
                }
                var nodes = document.querySelectorAll(spec.selector || 'body');
                var limit = Math.min(Number(spec.limit) || 20, 100);
                var fields = spec.fields || {};
                var out = [];
                for (var i = 0; i < nodes.length && out.length < limit; i++) {
                  var item = {};
                  for (var key in fields) item[key] = pick(nodes[i], fields[key]);
                  out.push(item);
                }
                return JSON.stringify({ ok: true, data: out });
              } catch (error) {
                return JSON.stringify({ ok: false, error: String((error && error.message) || error) });
              }
            })()
        """.trimIndent()
    }

    /**
     * 在当前页面上下文里执行一次同源 GET，把响应文本交回调用方。
     *
     * ## 为什么必须用 JavascriptInterface 收结果
     *
     * `evaluateJavascript` 的回调只拿得到**脚本的同步返回值**。Promise 要等网络，
     * 兑现时该回调早已执行完（返回 `{}` 或 `null`），拿不到响应体。所以页面里用
     * `__lbJsonFetchHost.report(token, payload)` 把异步结果推回宿主。
     *
     * ## 关键点
     *
     * - `credentials:'include'` 才能带上站点 Cookie（含 `cf_clearance`）；
     * - 只 GET，不做写操作；
     * - 超时兜住：WebView 卡死时不能让插件 Promise 永远悬着；
     * - 已加载过的页面立刻请求；静默拉起的页面等 `onPageFinished` 后调用。
     */
    private inner class JsonFetchHost {
        @JavascriptInterface
        fun report(token: String, payload: String) {
            val pending = jsonPending.remove(token) ?: return
            pending(java.net.URLDecoder.decode(payload, "UTF-8"))
        }
    }

    /** token → 等待结果的回调；`@JavascriptInterface` 回调在 WebView 线程，需切回主线程 */
    private val jsonPending =
        java.util.concurrent.ConcurrentHashMap<String, (String) -> Unit>()
    private val jsonTokenSeq = java.util.concurrent.atomic.AtomicLong(0)

    private fun runJsonFetch(url: String, callback: (String) -> Unit) {
        if (!::webView.isInitialized) {
            callback("""{"ok":false,"error":"页面尚未就绪"}""")
            return
        }
        val host = Uri.parse(url).host?.lowercase().orEmpty()
        if (host.isEmpty() || !(host == siteHost || host.endsWith(".$siteHost"))) {
            // 二次防线：即使上层漏校验，也只允许本容器的站点及其子域
            callback("""{"ok":false,"error":"只能读取当前站点的数据"}""")
            return
        }
        val token = "json#${jsonTokenSeq.incrementAndGet()}"
        val done = java.util.concurrent.atomic.AtomicBoolean(false)
        val finish: (String) -> Unit = { raw ->
            if (done.compareAndSet(false, true)) {
                jsonPending.remove(token)
                Handler(Looper.getMainLooper()).post { callback(raw) }
            }
        }
        jsonPending[token] = finish
        scope.launch {
            kotlinx.coroutines.delay(JSON_TIMEOUT_MS)
            if (!done.get()) finish("""{"ok":false,"error":"页面取数超时"}""")
        }
        val urlLiteral = Json.encodeToString(String.serializer(), url)
        val tokenLiteral = Json.encodeToString(String.serializer(), token)
        val script = """
            (function(){
              var token = $tokenLiteral;
              var report = function (data) {
                try {
                  window.__lbJsonFetchHost.report(token, encodeURIComponent(JSON.stringify(data)));
                } catch (e) { /* 通道已销毁，忽略 */ }
              };
              try {
                fetch($urlLiteral, {
                  method: 'GET',
                  credentials: 'include',
                  headers: { 'Accept': 'application/json' }
                }).then(function (res) {
                  return res.text().then(function (text) {
                    report({ ok: res.ok, status: res.status, text: text });
                  });
                }).catch(function (error) {
                  report({ ok: false, status: 0, text: String((error && error.message) || error) });
                });
              } catch (error) {
                report({ ok: false, status: 0, text: String((error && error.message) || error) });
              }
            })()
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    /**
     * 把页面回传的原始响应收敛成宿主信封。
     *
     * 页面只回 `{ok, status, text}`（text 是站点原始响应体）；这里判断：
     * 非 2xx 一律报错并带上状态码，方便插件区分「没登录（401/403）」与「真的出错」；
     * 2xx 直接把 text 当 JSON 下发，解析不了也原样给，插件自己决定怎么处理。
     */
    private fun decodeJsonFetch(raw: String): String {
        val parsed = runCatching {
            Json.parseToJsonElement(raw) as? JsonObject
        }.getOrNull() ?: return """{"ok":false,"error":"页面返回了无法解析的结果"}"""
        val ok = (parsed["ok"] as? JsonPrimitive)?.contentOrNull == "true"
        val status = (parsed["status"] as? JsonPrimitive)?.contentOrNull?.toIntOrNull() ?: 0
        val text = (parsed["text"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        if (!ok || status !in 200..299) {
            val reason = if (status > 0) "HTTP $status" else text.take(200)
            return buildJsonObject {
                put("ok", false)
                put("error", "页面取数失败（$reason）")
            }.toString()
        }
        if (text.toByteArray(Charsets.UTF_8).size > JSON_MAX_BYTES) {
            return """{"ok":false,"error":"页面返回数据过大"}"""
        }
        val element = runCatching { Json.parseToJsonElement(text) }.getOrNull()
            ?: return """{"ok":false,"error":"页面返回的不是 JSON"}"""
        return buildJsonObject {
            put("ok", true)
            put("data", element)
        }.toString()
    }

    /**
     * 包内页原生桥（阶段 3）。
     *
     * 只对 `lbplugin.localhost` 注册；方法白名单与前端 `protocol.ts` 对齐，
     * 只放行不依赖 Activity 回调的三种：`plugin.action`、`plugin.session.submit`、
     * `http.fetch`。扫码与媒体需要界面层能力，暂不支持并返回明确错误。
     *
     * 调用统一交给 Rust 核心执行——与主界面同一条业务实现；参数里的
     * `pluginId`/`instanceId` 由宿主覆写，页面无法冒用别的插件身份。
     */
    private inner class PluginPageBridge {
        @JavascriptInterface
        fun post(payload: String) {
            val message = runCatching {
                Json.parseToJsonElement(payload) as? JsonObject
            }.getOrNull() ?: return
            if ((message["type"] as? JsonPrimitive)?.contentOrNull != "call") return
            val requestId = (message["requestId"] as? JsonPrimitive)?.contentOrNull ?: return
            val method = (message["method"] as? JsonPrimitive)?.contentOrNull ?: return
            val requestIdValue = requestId
            val mediaMethod = nativeMediaMethod(method)
            if (mediaMethod != null) {
                val sink = PluginPageRuntime.mediaCall
                if (sink == null) {
                    deliverResult(requestIdValue, false, null, "当前平台不支持媒体播放")
                    return
                }
                val base = message["params"] as? JsonObject ?: JsonObject(emptyMap())
                val withIds = JsonObject(
                    base + mapOf(
                        "pluginId" to JsonPrimitive(pluginId),
                        "instanceId" to JsonPrimitive(instanceId),
                    ),
                )
                Handler(Looper.getMainLooper()).post {
                    sink(mediaMethod, withIds) { response -> deliverEnvelope(requestIdValue, response) }
                }
                return
            }
            if (method !in PLUGIN_PAGE_METHODS) {
                deliverResult(requestIdValue, false, null, "该方法不在沉浸页白名单内")
                return
            }
            val params = message["params"]
            scope.launch {
                val response = withContext(Dispatchers.IO) {
                    runCatching { dispatchPluginCall(method, params) }.getOrElse { CORE_UNAVAILABLE }
                }
                val parsed = runCatching {
                    Json.parseToJsonElement(response) as? JsonObject
                }.getOrNull()
                val ok = (parsed?.get("ok") as? JsonPrimitive)?.contentOrNull == "true"
                val result = parsed?.get("result")
                val error = ((parsed?.get("error") as? JsonObject)
                    ?.get("message") as? JsonPrimitive)?.contentOrNull
                deliverResult(requestId, ok, result, error)
            }
        }
    }

    /** 交给 Rust 核心执行；参数身份一律由宿主覆盖 */
    private fun dispatchPluginCall(method: String, params: JsonElement?): String {        if (!RustCoreRuntime.available) return CORE_UNAVAILABLE
        val base = params as? JsonObject ?: JsonObject(emptyMap())
        val withIds = JsonObject(
            base + mapOf(
                "pluginId" to JsonPrimitive(pluginId),
                "instanceId" to JsonPrimitive(instanceId),
            ),
        )
        return RustCoreRuntime.call(method, withIds.toString()) ?: CORE_UNAVAILABLE
    }

    /** 把页面侧的 `media.*` 映射到宿主 Media3 控制器的方法名 */
    private fun nativeMediaMethod(method: String): String? = when (method) {
        "media.play" -> "media.native.play"
        "media.pause" -> "media.native.pause"
        "media.resume" -> "media.native.resume"
        "media.stop" -> "media.native.stop"
        "media.seek" -> "media.native.seek"
        else -> null
    }

    /** 把控制器返回的信封拆成 result/error，再投给页面 */
    private fun deliverEnvelope(requestId: String, response: String) {
        val parsed = runCatching { Json.parseToJsonElement(response) as? JsonObject }.getOrNull()
        val ok = (parsed?.get("ok") as? JsonPrimitive)?.contentOrNull == "true"
        val result = parsed?.get("result")
        val error = ((parsed?.get("error") as? JsonObject)
            ?.get("message") as? JsonPrimitive)?.contentOrNull
        deliverResult(requestId, ok, result, error)
    }

    private fun deliverResult(
        requestId: String,
        ok: Boolean,
        result: JsonElement?,
        error: String?,
    ) {
        val message = buildJsonObject {
            put("lbf", 1)
            put("ch", "native")
            put("type", "result")
            put("requestId", requestId)
            put("ok", ok)
            put("result", result ?: JsonNull)
            if (error != null) put("error", error)
        }
        deliverToPage(message.toString())
    }

    /** 包内页就绪后补一条 init；proxy/config 暂不支持，按 null 下发 */
    private fun sendInit() {
        val message = buildJsonObject {
            put("lbf", 1)
            put("ch", "native")
            put("type", "init")
            put("payload", buildJsonObject {
                put("pluginId", pluginId)
                put("instanceId", instanceId)
                put("title", "")
                put("proxy", JsonNull)
                put("config", JsonNull)
            })
        }
        deliverToPage(message.toString())
    }

    /** 主线程投递给页面；页面还没装好运行时就直接丢弃 */
    private fun deliverToPage(messageJson: String) {
        if (!::webView.isInitialized) return
        val literal = Json.encodeToString(String.serializer(), messageJson)
        webView.post {
            webView.evaluateJavascript(
                "window.__lbLifeboardDeliver&&window.__lbLifeboardDeliver($literal)",
                null,
            )
        }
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
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
    }

    private fun setupEdgeToEdge() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        window.setBackgroundDrawable(ColorDrawable(if (isDark) Color.parseColor("#0B0B0C") else Color.WHITE))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
    }

    /** 透明系统栏下图标明暗必须与页面底色一致，否则状态栏看不见 */
    private fun applySystemBarAppearance() {
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = !isDark
        controller.isAppearanceLightNavigationBars = !isDark
    }

    /** 页面内容避开状态栏、手势条与刘海；关闭按钮同步下移 */
    private fun applySafeAreaInsets() {
        val root = findViewById<FrameLayout>(android.R.id.content).getChildAt(0) as? FrameLayout
            ?: return
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            view.updatePadding(left = bars.left, top = bars.top, right = bars.right, bottom = bars.bottom)
            insets
        }
        ViewCompat.requestApplyInsets(root)
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    /**
     * 先应用皮肤再导航。
     *
     * document-start 脚本必须在 `loadUrl` 之前注册，否则首个文档赶不上注入；
     * 皮肤失败不影响页面打开（与 iframe 路径的「安全降级」一致）。
     */
    protected open fun loadWithSkin(url: String) {
        navigation.navigate(SurfaceTarget(pluginId, instanceId, url)) {
            val resolutionId = intent.getStringExtra(EXTRA_RESOLUTION_ID).orEmpty().trim()
            if (resolutionId.isEmpty()) {
                webView.loadUrl(url)
                null
            } else scope.launch {
                withContext(Dispatchers.IO) { runCatching { applySkin(resolutionId) } }
                if (isFinishing || isDestroyed) return@launch
                webView.loadUrl(url)
            }
        }
    }

    /** 只读校验 + 读包内资源 + 注册 document-start；任何一步失败都按无皮肤打开 */
    protected open suspend fun applySkin(resolutionId: String) {
        if (!RustCoreRuntime.available) return
        val envelope = RustCoreRuntime.call(
            "surface.skin.plan",
            buildJsonObject { put("resolutionId", resolutionId) }.toString(),
        ) ?: return
        val plan = (runCatching { Json.parseToJsonElement(envelope) }.getOrNull() as? JsonObject)
            ?.get("result") as? JsonObject ?: return
        if ((plan["state"] as? JsonPrimitive)?.contentOrNull != "ready") return
        val origin = (plan["origin"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val digest = (plan["skinDeclarationDigest"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        // 快照里的 pluginId 才是权威来源：桥参数里的 pluginId 只用于白名单复核
        val owner = (plan["pluginId"] as? JsonPrimitive)?.contentOrNull ?: pluginId
        val assets = SurfaceSkinRuntime.backend?.surfaceSkin(owner) ?: return
        if (origin.isEmpty() || assets.digest != digest) return
        withContext(Dispatchers.Main) {
            skinInjector?.activate(resolutionId, origin, assets.script, assets.style)
        }
    }

    /**
     * `singleTask` 下再次进入会复用本实例：地址变了就重载，避免叠出第二个容器。
     * 相同地址重复点击只回前台，不重新加载（登录/挑战进度不丢）。
     */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val url = intent.getStringExtra(EXTRA_URL).orEmpty().trim()
        if (!isLoadableUrl(url)) return
        val nextHost = Uri.parse(url).host?.lowercase()?.trimEnd('.') ?: return
        setIntent(intent)
        siteHost = nextHost
        pluginId = intent.getStringExtra(EXTRA_PLUGIN_ID).orEmpty()
        instanceId = intent.getStringExtra(EXTRA_INSTANCE_ID).orEmpty()
        val nextPlugin = PluginWebPath.isPluginHost(nextHost)
        if (::webView.isInitialized) {
            // 模式切换时同步桥的注册/注销：外站页面绝不能挂着插件桥
            if (nextPlugin && !pluginPage) {
                webView.addJavascriptInterface(PluginPageBridge(), NATIVE_HOST)
            } else if (!nextPlugin && pluginPage) {
                webView.removeJavascriptInterface(NATIVE_HOST)
            }
        }
        pluginPage = nextPlugin
        if (::webView.isInitialized) loadWithSkin(url)
    }

    override fun onStart() {
        super.onStart()
        // 全局定时器可能被别的 Activity 的 onStop 暂停过；回到前台先恢复，
        // 否则站点启动脚本（依赖定时器/任务队列）会一直不执行
        if (::webView.isInitialized) webView.resumeTimers()
    }

    override fun onStop() {
        // 与主界面同一口径：整个应用都没有可见 Activity 时才暂停全局定时器
        if (::webView.isInitialized && AppForegroundGate.startedCount() <= 1) {
            webView.pauseTimers()
        }
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) webView.onResume()
    }

    override fun onPause() {
        if (::webView.isInitialized) {
            webView.onPause()
            // 立刻把 Cookie 落盘：进程随时可能被系统回收，登录态不能等退出才写
            runCatching { CookieManager.getInstance().flush() }
        }
        super.onPause()
    }

    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
            return
        }
        super.onBackPressed()
    }

    override fun onDestroy() {
        PluginPageRuntime.eventSink = null
        // 皮肤注册绑定本容器的 WebView，销毁前先确认移除
        skinInjector?.clearAll()
        skinInjector = null
        scope.cancel()
        if (::webView.isInitialized) {
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.stopLoading()
            webView.destroy()
        }
        if (current?.get() === this) current = null
        // 页面销毁时把还没回结果的取数请求收敛掉，否则插件那边的 Promise 会永远悬着
        failPendingJsonRequests("页面已关闭，取数中断")
        cancelHide()
        // 只在本容器真正销毁时通知一次：配置变化已声明不重建，不会误触发。
        // 最小化与关闭用不同事件：前者保留浮标，后者收起覆盖层。
        if (!closedNotified && pluginId.isNotEmpty()) {
            closedNotified = true
            if (minimizedNotified) dispatchMinimized(pluginId) else dispatchClosed(pluginId)
        }
        super.onDestroy()
    }
}
