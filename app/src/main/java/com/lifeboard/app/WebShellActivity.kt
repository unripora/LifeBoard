package com.lifeboard.app

import android.annotation.SuppressLint
import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Debug
import android.os.Process
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import com.lifeboard.app.media.MediaPlaybackController
import com.lifeboard.app.platform.AndroidAppIconProvider
import com.lifeboard.app.platform.AndroidCapabilities
import com.lifeboard.app.platform.AndroidSkinInjector
import com.lifeboard.app.platform.AndroidTextFileExporter
import com.lifeboard.app.platform.AppForegroundGate
import com.lifeboard.app.platform.BridgeAccessGuard
import com.lifeboard.app.rust.PluginWebRuntime
import com.lifeboard.app.rust.RustCoreRuntime
import com.lifeboard.app.rust.RustPlatformSync
import com.lifeboard.app.sync.AndroidSyncService
import com.lifeboard.app.sync.SyncFileAccess
import com.lifeboard.app.web.PluginRuntime
import com.lifeboard.app.web.PluginWebAssets
import com.lifeboard.app.web.PluginWebPath
import com.lifeboard.server.notice.ScreenCaptureAccessibilityService
import com.lifeboard.server.notify.HeaderNotificationService
import com.lifeboard.server.platform.AndroidNotifier
import com.lifeboard.server.platform.AndroidIpcDebugBackend
import com.lifeboard.server.platform.AndroidPlatformDependencies
import com.lifeboard.server.plugin.AndroidKeystoreCodec
import com.lifeboard.server.plugin.PluginManager
import com.lifeboard.shared.bridge.ApplicationBridge
import com.lifeboard.shared.bridge.BridgeContract
import com.lifeboard.shared.bridge.BridgeJson
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.platform.BarcodeScanException
import com.lifeboard.shared.platform.FilePicker
import com.lifeboard.shared.platform.SettingsStore
import com.lifeboard.shared.platform.TextFileExporter
import com.lifeboard.shared.plugin.fs.AndroidPluginFileSystem
import com.lifeboard.shared.plugin.web.SharedPluginWebBackend
import com.lifeboard.shared.proxy.PluginProxyServer
import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.web.WebAssetPath
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume
import kotlin.math.roundToInt
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * 安卓 Web 外壳（M3）：一个 `WebView` 承载全部界面。
 *
 * ## 资源从哪来
 *
 * `web/dist` 由 Gradle 拷进 `assets/web/`，通过拦截 `http://127.0.0.1:18412/...`
 * 返回（而不是 `file://`）：`file://` 下 ES 模块被当作跨域直接拒绝，Vite 产物是
 * `<script type="module">`，用文件协议必然白屏。回环 http 仍是安全上下文
 * （`localStorage`、`crypto` 等按预期可用），同时避免 https 宿主页把插件局域网
 * http 页面按混合内容拦掉。
 *
 * ## 为什么不用 `WebViewAssetLoader`
 *
 * 那要多引一份 `androidx.webkit`；这里只有「从 assets 读静态文件」一件事，
 * 二十行拦截就能做完，MIME 还能与桌面壳共用 [WebAssetPath] 的同一张表。
 *
 * ## 入口
 *
 * 本 Activity 是唯一的界面入口（launcher）。Compose 回滚壳已删除，
 * 不再有 `ui_shell` 偏好或启动转跳。
 */
class WebShellActivity : ComponentActivity() {

    private var webView: WebView? = null
    private var bridge: ApplicationBridge? = null

    /** 沉浸页覆盖层挂载的容器（与主 WebView 同窗口叠放） */
    private var surfaceContainer: FrameLayout? = null

    /** 沉浸页注册表的宿主桥：负责挂载覆盖层、焦点切换与事件上抛 */
    private val surfaceHost = object : com.lifeboard.app.web.SurfaceWebRegistry.Host {
        override val activity: Activity get() = this@WebShellActivity

        override fun attachSurface(view: View) {
            val container = surfaceContainer ?: return
            container.addView(
                view,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                ),
            )
        }

        override fun setSurfaceVisible(visible: Boolean) {
            val main = webView ?: return
            if (visible) main.clearFocus() else main.requestFocus()
        }

        override fun emitSurfaceEvent(event: String, payload: JsonObject) {
            bridge?.eventBus?.emit(event, payload)
        }
    }

    /** 沉浸页皮肤的原生注入器（M4）；随 WebView 实例生灭 */
    private var skinInjector: AndroidSkinInjector? = null

    /** 皮肤资源读取：与 Rust 核心共用同一个网页后端（同一份 filesDir 与插件扫描） */
    private var skinBackend: SharedPluginWebBackend? = null

    /**
     * 插件网页（`http://lbplugin.localhost`）的静态资源读取。
     *
     * 桌面端由 Tauri 注册 `lbplugin` 协议，Android 没有等价的协议注册，
     * 只能在 [AssetClient.shouldInterceptRequest] 里按同一套规则回包。
     * 与插件宿主共用同一份 filesDir 和盘面（见 [PluginManager.snapshots]）。
     */
    private var pluginWebAssets: PluginWebAssets? = null

    /**
     * 插件网页的引导脚本（assets `plugin-runtime.js`，`__LB_TIMEOUT__` 已替换）。
     *
     * 与桌面 `protocol.rs` 的 `RUNTIME_SOURCE` 同一份内容；读取失败为 null，
     * 此时 `runtime.js` 与 HTML 注入都退化为「不注入」，页面仍可显示但桥不可用。
     */
    private val pluginRuntimeScript: String? by lazy {
        runCatching {
            assets.open(PluginRuntime.ASSET_NAME)
                .use { PluginRuntime.prepare(it.readBytes().toString(Charsets.UTF_8)) }
        }.onFailure {
            AppLogger.error("读取插件网页运行时脚本失败", it)
        }.getOrNull()
    }

    /** 多设备同步：壳层拦截 `sync.*`，网络在 OkHttp、合并与落地在 Rust 核心（M3） */
    @Volatile
    private var syncService: AndroidSyncService? = null

    /** 系统级后台音频（Media3）：Web 只做 UI，播放真源在原生前台服务 */
    private var mediaBridge: MediaPlaybackController? = null

    /**
     * 本次进程的 Rust 核心是否可用。
     *
     * `.so` 成功加载与建库时才为 true。**没有回退路径**：为 false 时业务桥调用
     * 直接返回 `CORE_UNAVAILABLE`，用户看到明确报错而不是悄悄换一套实现。
     * 固定走 Kotlin 的平台能力（扫码、导出、提醒、资源卡等）不受此开关影响。
     *
     * 冷启动时 `CoreHandle.open` 可能要建库/迁移，或正被 `LifeBoardApp` 持锁启动，
     * 不能在 `onCreate` 主线程同步等（D.4）。所以在 IO 线程判定后完成这个信号；
     * 就绪前到达的桥调用在各自的协程里挂起等待，不阻塞主线程。
     */
    private val rustCoreEnabled = CompletableDeferred<Boolean>()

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

    /**
     * WebView 内 `<input type=file>` 的回调。
     *
     * 与 [pendingPickCallback] **分开**：插件安装与 SVG 导入可能先后触发，
     * 共用单槽会互相覆盖，表现为「选完文件没反应」。
     */
    private var pendingWebFileCallback: ValueCallback<Array<Uri>>? = null

    /** WebView 文件选择：返回单个 content URI；取消时回传 null */
    private val pickWebFile =
        registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
            val callback = pendingWebFileCallback
            pendingWebFileCallback = null
            callback?.onReceiveValue(if (uri == null) null else arrayOf(uri))
        }

    /**
     * 本 Activity 的文件选择器。Rust 核心在无界面进程也能启动，因此选择器
     * 只能在界面可见期间绑定给核心（见 [RustCoreRuntime.bindFilePicker]）。
     */
    private var filePickerRef: FilePicker? = null

    /**
     * 文本文件导出（日志、主题包）。
     *
     * Android 走系统分享面板；主题包可能远超剪贴板长度，必须落成文件再交给用户。
     */
    private var textFileExporter: TextFileExporter? = null

    /**
     * 能力快照（D10）。
     *
     * 权限类判定要查系统服务，放在 IO 线程算一次缓存；页面加载前注入
     * `window.__lifeboardCapabilities`，同时给前端留一个同步读取入口
     * （注入与脚本执行存在时序竞态，同步入口兜底）。
     */
    @Volatile
    private var capabilitiesJson: String? = null

    /**
     * 系统栏/刘海安全区，换算成 CSS 像素后注入页面。
     *
     * 界面现在铺满整块屏幕（含状态栏与手势条区域），内容留白必须由 Web 层
     * 用 `--lb-safe-*` 变量自行让开；否则页签会被状态栏时钟压住。
     * 原生只负责测量与注入，具体留白位置仍在 CSS 里决定。
     */
    private var latestInsets: WindowInsetsCompat? = null
    private var lastInsetsCss: String? = null

    /** 明暗偏好从这里读，用于决定状态栏/导航栏图标是深色还是浅色 */
    private var settingsStore: SettingsStore? = null

    /**
     * 主页面令牌（1.6）。
     *
     * 只在入口页加载时生成并注入主 frame；插件 iframe 与外部页面拿不到，
     * 桥调用会被 [BridgeAccessGuard] 拒绝。顶层文档不可信时同步作废。
     */
    @Volatile
    private var bridgeToken: String? = null

    /** 当前顶层文档是否为本应用入口页；与令牌一起构成桥的放行条件 */
    @Volatile
    private var documentTrusted = false

    private val pickDocument =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            val callback = pendingPickCallback
            pendingPickCallback = null
            callback?.invoke(uri)
        }

    /** 本地备份：系统「保存到文件」的回调挂点（与插件选择器分开，互不覆盖） */
    private var pendingSaveCallback: ((Uri?) -> Unit)? = null
    private val createBackupDocument =
        registerForActivityResult(ActivityResultContracts.CreateDocument("application/gzip")) { uri ->
            val callback = pendingSaveCallback
            pendingSaveCallback = null
            callback?.invoke(uri)
        }

    /** 本地恢复：系统「打开文件」的回调挂点 */
    private var pendingOpenBackupCallback: ((Uri?) -> Unit)? = null
    private val openBackupDocument =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            val callback = pendingOpenBackupCallback
            pendingOpenBackupCallback = null
            callback?.invoke(uri)
        }

    /** 同步页本地备份/恢复：用 SAF 选文件，把 Activity 结果桥接成挂起函数 */
    private val syncFileAccess = object : SyncFileAccess {
        override suspend fun save(suggestedName: String, bytes: ByteArray): Boolean? {
            val uri = pickForSave(suggestedName) ?: return null
            return withContext(Dispatchers.IO) {
                runCatching {
                    contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                    true
                }.getOrDefault(false)
            }
        }

        override suspend fun open(): ByteArray? {
            val uri = pickForOpen() ?: return null
            return withContext(Dispatchers.IO) {
                runCatching {
                    contentResolver.openInputStream(uri)?.use { it.readBytes() }
                }.getOrNull()
            }
        }
    }

    private suspend fun pickForSave(name: String): Uri? =
        suspendCancellableCoroutine { continuation ->
            runOnUiThread {
                pendingSaveCallback = { uri -> if (continuation.isActive) continuation.resume(uri) }
                try {
                    createBackupDocument.launch(name)
                } catch (_: Throwable) {
                    pendingSaveCallback = null
                    if (continuation.isActive) continuation.resume(null)
                }
            }
        }

    private suspend fun pickForOpen(): Uri? =
        suspendCancellableCoroutine { continuation ->
            runOnUiThread {
                pendingOpenBackupCallback = { uri -> if (continuation.isActive) continuation.resume(uri) }
                try {
                    openBackupDocument.launch(
                        arrayOf("application/gzip", "application/octet-stream", "*/*"),
                    )
                } catch (_: Throwable) {
                    pendingOpenBackupCallback = null
                    if (continuation.isActive) continuation.resume(null)
                }
            }
        }

    /** 扫码结果回调；成功/失败/取消三态由 resultCode 区分（见 BarcodeScanActivity） */
    private var pendingScanCallback: ((String?) -> Unit)? = null
    private var pendingScanError: ((Throwable) -> Unit)? = null

    /**
     * 是否已拉起扫码页。
     *
     * `ActivityResultLauncher` 只挂一组结果回调：并发调用时后一次会覆盖前一次的回调，
     * 先返回的结果落到错误的请求上，前一次则永远悬挂。所以同一时刻只放行一个扫码请求，
     * 其余立即以 [BarcodeScanException.BUSY] 失败，而不是排队干等。
     */
    @Volatile
    private var scanActive = false

    private val scanBarcode =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val onResult = pendingScanCallback
            val onError = pendingScanError
            pendingScanCallback = null
            pendingScanError = null
            scanActive = false
            when (result.resultCode) {
                Activity.RESULT_OK -> onResult?.invoke(
                    result.data?.getStringExtra(BarcodeScanActivity.EXTRA_RESULT),
                )

                BarcodeScanActivity.RESULT_ERROR -> onError?.invoke(
                    AndroidBarcodeScanner.errorOf(
                        result.data?.getStringExtra(BarcodeScanActivity.EXTRA_ERROR_CODE),
                    ),
                )

                // 返回键 / 用户主动取消：不算错误
                else -> onResult?.invoke(null)
            }
        }

    /** 桥方法 `barcode.scan` 的入口：拉起扫码页，回调由上面的 launcher 接 */
    private fun launchBarcodeScan(
        continuous: Boolean,
        onResult: (String?) -> Unit,
        onError: (Throwable) -> Unit,
    ) {
        // 桥调用已在 IO 线程，启动 Activity 必须回主线程
        runOnUiThread {
            if (scanActive) {
                onError(
                    BarcodeScanException(
                        BarcodeScanException.BUSY,
                        "扫码界面已打开，请先完成当前扫码",
                    ),
                )
                return@runOnUiThread
            }
            pendingScanCallback = onResult
            pendingScanError = onError
            scanActive = true
            val intent = Intent(this, BarcodeScanActivity::class.java)
                .putExtra(BarcodeScanActivity.EXTRA_CONTINUOUS, continuous)
            try {
                scanBarcode.launch(intent)
            } catch (t: Throwable) {
                // Activity 未处于可启动状态时 launcher 会抛；不复位状态会让后续扫码永久被判「扫码中」
                pendingScanCallback = null
                pendingScanError = null
                scanActive = false
                onError(t)
            }
        }
    }

    /**
     * 调用方协程取消：摘掉回调即可。
     *
     * 扫码页可能已经打开，[scanActive] 保持到它真的返回结果，避免取消后立刻再拉起第二个扫码页。
     */
    private fun cancelBarcodeScan() {
        runOnUiThread {
            pendingScanCallback = null
            pendingScanError = null
        }
    }

    /** 通知权限申请结果；系统会写回权限表，这里无需额外处理（M9） */
    private val requestNotification =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // 界面铺满整个屏幕（状态栏与手势条区域也由页面绘制），
        // 内容留白交给 Web 层按 --lb-safe-* 变量处理
        setupEdgeToEdge()

        // Android 13+ 不运行时申请的话所有提醒都发不出去，而界面上看起来一切正常。
        // Web 壳同样要申请：它与 Compose 壳共用同一套提醒链路（M9）
        ensureNotificationPermission()

        // 与 Compose 壳用同一份装配。必须走 forActivity：forProcess 会把文件选择器、
        // 应用图标与日志导出都换成「不可用」，页面上会表现为安装插件没反应、
        // 关于页没有图标、日志页没有导出按钮
        val deps = AndroidPlatformDependencies.forActivity(
            context = this,
            launcher = { mimeTypes, onResult ->
                // Kotlin 桥调用已移到 IO 线程（D.2），弹选择器必须切回主线程
                runOnUiThread {
                    pendingPickCallback = onResult
                    pickDocument.launch(mimeTypes)
                }
            },
            appIcon = AndroidAppIconProvider(this),
            textExporter = AndroidTextFileExporter(this),
        )
        filePickerRef = deps.filePicker
        textFileExporter = deps.textExporter
        // 明暗偏好决定状态栏/导航栏图标颜色；透明系统栏下必须自己定
        settingsStore = deps.settings
        applySystemBarIconAppearance()
        // 多设备同步：配置与桌面共用同一批设置键，凭据复用 Keystore 加密路径（M3）
        syncService = AndroidSyncService(this, deps.settings, AndroidKeystoreCodec(this))
        // 网页后端与代理配置走进程级单例：Application（含 Worker 拉起的进程）
        // 与 Activity 必须共用同一份 CookieJar 与白名单，否则插件登录态会在
        // `http.fetch` 与本地代理端口之间割裂。
        val proxyStore = PluginWebRuntime.proxyStore(this)
        val webBackend = PluginWebRuntime.backend(this, deps.plugins, deps.pluginInvoker)
        // 皮肤注入需要读包内 surface/ 资源：与核心共用同一个后端实例，
        // 避免在 Activity 里另建一份 filesDir 访问与插件扫描
        skinBackend = webBackend
        // 独立站点容器读皮肤资源也要用同一个只读后端
        com.lifeboard.app.web.SurfaceSkinRuntime.backend = webBackend
        // 插件网页走 `http://lbplugin.localhost/<id>/...`（与桌面 `lbplugin` 协议同形）。
        // 信任状态与包名一律取自插件盘面：未信任插件不提供任何网页资源。
        val pluginFiles = AndroidPluginFileSystem(applicationContext.filesDir)
        pluginWebAssets = PluginWebAssets(
            fileSystem = pluginFiles,
            trustedArchive = { pluginId ->
                PluginManager.snapshots(applicationContext).value.installed
                    .firstOrNull { it.pluginId == pluginId && it.trusted }
                    ?.archiveName
            },
        )
        // 独立容器加载包内页时复用同一份资源与引导脚本（阶段 3）
        com.lifeboard.app.web.PluginPageRuntime.assets = pluginWebAssets
        com.lifeboard.app.web.PluginPageRuntime.runtimeScript = pluginRuntimeScript
        // Rust 核心（Phase 8.6）。应用启动时已尝试过一次；这里调用是幂等的。
        // 不再读 `ui_core` 偏好：核心启动失败就让桥调用报错（见 rustCoreEnabled），
        // 不做「整体切到 Kotlin 业务实现」的回落。
        lifecycleScope.launch(Dispatchers.IO) {
            val enabled = try {
                RustCoreRuntime.ensureStarted(this@WebShellActivity, deps)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Throwable) {
                false
            }
            if (!enabled) {
                AppLogger.error("Rust 核心不可用，业务桥将直接返回 CORE_UNAVAILABLE")
            }
            rustCoreEnabled.complete(enabled)
        }
        // 插件通知（`plugin:<id>[#<instanceId>]`）点击后直达对应账号的详情页。
        // 与 Compose 壳注册的是同一个契约方法；「打开哪个页面」仍由这个回调决定
        (deps.notifier as? AndroidNotifier)?.setOnNotificationClick { payload ->
            handleNotificationPayload(payload)
        }
        // 冷启动时通知带来的 payload：onCreate 之后没有 onNewIntent，必须这里读
        handleNotificationIntent(intent)
        // 扫码（QCBookLog）：界面层持有 launcher，桥方法与 js 插件共用同一实现
        val barcodeScanner = AndroidBarcodeScanner(::launchBarcodeScan, ::cancelBarcodeScan)
        BarcodeScannerRegistry.bind(barcodeScanner)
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
            // IPC 双通道自检（1.2）：Web 调试页与 Compose 调试页共用同一份动作
            ipcDebug = AndroidIpcDebugBackend(this),
            // 扫码（QCBookLog M1）：由 Activity 的 launcher 承载结果回调
            barcodeScanner = barcodeScanner,
        )
        val proxy = PluginProxyServer(webBackend, proxyStore)
        bridge = ApplicationBridge(services, proxy = proxy)
        // 系统级后台音频：状态事件经 eventBus 推给 Web，播放本身在原生服务里。
        // 白名单与插件网页/代理端口共用同一份生效值，桥层再复核一次地址
        mediaBridge = MediaPlaybackController(
            context = this,
            allowlistOf = { pluginId -> webBackend.effectiveAllowlist(pluginId) },
        ) { event, payload ->
            bridge?.eventBus?.emit(event, payload)
        }
        // 独立容器里的包内页媒体调用也走同一个控制器（阶段 5）
        com.lifeboard.app.web.PluginPageRuntime.mediaCall = { method, params, callback ->
            val controller = mediaBridge
            if (controller == null) {
                callback(
                    "{\"ok\":false,\"error\":{\"code\":\"MEDIA_UNSUPPORTED\"," +
                        "\"message\":\"当前界面不支持原生播放\"}}",
                )
            } else {
                controller.handle(method, params, callback)
            }
        }
        // 绑定 socket 不要在 UI 线程；恢复失败只影响插件直连端口，不影响界面。
        // 与 onDestroy 的停止共用同一条串行线程：Activity 重建时旧实例先停、新实例再绑，
        // 不会因为端口还没释放而恢复失败
        PROXY_EXECUTOR.execute { runCatching { proxy.restore() } }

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
                    // 内嵌沉浸页里的包内页也要收到同一份宿主事件
                    com.lifeboard.app.web.SurfaceWebRegistry.deliverHostEvent(event.event, event.payload)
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
            // 前端资源随 APK 一起发版：命中 HTTP 缓存只会让升级后仍跑旧页面，
            // 因此强制不读缓存。资源走内存拦截，关掉缓存不会带来网络开销。
            cacheMode = WebSettings.LOAD_NO_CACHE
            // 入口页走 http://127.0.0.1:18412（回环仍是安全上下文）；沉浸页里的插件
            // 外部站点多是局域网 http（如 QCBookLog）。如果宿主页是 https，这类子框架
            // 会被当混合内容拦掉，表现为一片空白。这里放开混合内容作为兜底，
            // 页面只由插件声明的私网地址进入。
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }
        web.addJavascriptInterface(JsBridge(), "lifeboardNative")
        // 皮肤注入器绑定当前 WebView：Activity 重建时旧实例随 onDestroy 清理，
        // 新实例由前端重新进入 Surface 时再激活（不能把旧 WebView 的注册带过来）
        skinInjector = AndroidSkinInjector(web)
        // 沉浸页会以 iframe 加载插件自带的外部站点（如局域网里的 QCBookLog）。
        // 那是第三方上下文，WebView 从 Lollipop 起默认拒绝第三方 Cookie，
        // 站点自己的登录态会立刻丢；这里统一放开，桥与代理仍按插件隔离。
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
        web.webViewClient = AssetClient()
        // HTML <input type=file> 必须由 WebChromeClient 接管，否则 Android 下点击不会弹选择器
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                val callback = filePathCallback ?: return false
                // 前一次选择尚未返回时先取消它，避免回调被覆盖后永久悬挂
                pendingWebFileCallback?.onReceiveValue(null)
                pendingWebFileCallback = callback
                return try {
                    // 统一用 */*：部分 ROM 不认识 image/svg+xml 会导致选择器不弹
                    pickWebFile.launch("*/*")
                    true
                } catch (_: Throwable) {
                    pendingWebFileCallback = null
                    callback.onReceiveValue(null)
                    false
                }
            }
        }

        // 全屏铺满：容器不加系统栏内边距，WebView 一直延伸到状态栏与手势条下方。
        // 需要避让的安全区由下面的监听换算成 CSS 变量推给页面，
        // 页面据此给页签和内容留白，系统栏区域仍是页面自己的背景色（不再是黑块）。
        val container = viewportContainer()
        container.addView(
            web,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        ViewCompat.setOnApplyWindowInsetsListener(container) { _, insets ->
            latestInsets = insets
            applySafeAreaInsets()
            // 原样返回，让子视图（WebView / 输入框）继续收到 IME 等 inset
            insets
        }
        setContentView(container)
        surfaceContainer = container
        com.lifeboard.app.web.SurfaceWebRegistry.bindHost(surfaceHost)

        // 常驻状态通知：Android 不做顶栏，插件卡片在通知里展示；
        // 前台服务同时配合无障碍采集维持进程。必须在 Activity 前台启动，
        // 避免 Android 12+ 的后台启动限制。
        HeaderNotificationService.start(this)

        // 返回键先退 Web 历史，退到底再交给系统（回桌面/上一个 Activity）
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (com.lifeboard.app.web.SurfaceWebRegistry.handleBackIfVisible()) return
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

        // 冷启动就带通知 payload 时，直接把目标路由写进首屏 URL。
        // `onPageFinished` 早于 React 挂载 `app.navigate` 监听，走事件会丢；
        // hash 路由在首屏加载时即生效，不依赖监听注册先后。
        val startUrl = pendingRoute?.let { route ->
            pendingRoute = null
            "$START_URL#$route"
        } ?: START_URL
        web.loadUrl(startUrl)
        attachViewportProbe(container)
    }

    /**
     * 让窗口铺满整块屏幕。
     *
     * targetSdk 35 起系统强制 edge-to-edge，但旧版本不会自动这么做；
     * 这里显式关闭「系统栏占位」，并把两个系统栏都设成透明，
     * 页面背景才能一直画到屏幕边缘（用户看到的黑色条正是窗口底色露出来的部分）。
     */
    private fun setupEdgeToEdge() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            // 手势条/三键导航的默认遮罩会给透明栏补一层黑色，必须关掉
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
    }

    /** 透明系统栏下，图标深/浅必须与应用明暗一致，否则浅色主题上时钟会看不见 */
    private fun applySystemBarIconAppearance() {
        val light = !isDarkTheme()
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = light
        controller.isAppearanceLightNavigationBars = light
    }

    /** 明暗偏好优先；「跟随系统」时看系统夜间模式 */
    private fun isDarkTheme(): Boolean =
        when (runCatching { settingsStore?.getString(KEY_THEME_MODE) }.getOrNull()) {
            "DARK" -> true
            "LIGHT" -> false
            else -> (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                Configuration.UI_MODE_NIGHT_YES
        }

    /**
     * 把状态栏、手势条与刘海的安全区换算成 CSS 像素，注入页面根变量。
     *
     * 只在数值变化时执行一次，避免每次 inset 回调都跑一段 JS。
     * 页面未就绪（导航中）跳过，`onPageFinished` 会再做一次。
     */
    private fun applySafeAreaInsets() {
        val insets = latestInsets ?: return
        val bars = insets.getInsets(
            WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
        )
        val density = resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
        fun cssPx(value: Int): String =
            if (value <= 0) "0px" else "${(value / density).roundToInt()}px"
        val top = cssPx(bars.top)
        val bottom = cssPx(bars.bottom)
        val left = cssPx(bars.left)
        val right = cssPx(bars.right)
        val css = "--lb-safe-top:$top;--lb-safe-bottom:$bottom;" +
            "--lb-safe-left:$left;--lb-safe-right:$right;"
        if (css == lastInsetsCss) return
        lastInsetsCss = css
        val view = webView ?: return
        if (!documentTrusted) return
        val script = "(function(){var s=document.documentElement.style;" +
            "s.setProperty('--lb-safe-top','$top');" +
            "s.setProperty('--lb-safe-bottom','$bottom');" +
            "s.setProperty('--lb-safe-left','$left');" +
            "s.setProperty('--lb-safe-right','$right');})()"
        view.evaluateJavascript(script, null)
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
     * payload 形如 `plugin:<id>`（默认账号）或 `plugin:<id>#<instanceId>`，
     * 后者直接打开对应账号的实例视图。
     */
    private fun handleNotificationPayload(payload: String?) {
        val rest = payload
            ?.takeIf { it.startsWith(PLUGIN_PAYLOAD_PREFIX) }
            ?.removePrefix(PLUGIN_PAYLOAD_PREFIX)
            ?.takeIf { it.isNotBlank() }
            ?: return
        val separator = rest.indexOf('#')
        val pluginId = if (separator >= 0) rest.substring(0, separator) else rest
        val instanceId = if (separator >= 0) rest.substring(separator + 1) else ""
        if (pluginId.isBlank()) return
        navigateTo(
            if (instanceId.isBlank()) {
                "/plugins/$pluginId"
            } else {
                "/plugins/$pluginId?instance=${Uri.encode(instanceId)}"
            },
        )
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
        // 必须直接传 JSON 对象字面量：前端 `app.navigate` 处理器按对象取 `route` 字段，
        // 若这里再经 String 序列化一次，页面收到的是一段字符串，字段取不到，跳转静默失效。
        val payloadLiteral = buildJsonObject { put("route", JsonPrimitive(route)) }.toString()
        val nameLiteral = BridgeJson.encodeToString(
            String.serializer(),
            BridgeContract.EVENT_APP_NAVIGATE,
        )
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
        com.lifeboard.app.web.SurfaceWebRegistry.onHostPause()
        // 解绑选择器：核心是进程级单例，不能长期持有已不可见的 Activity
        RustCoreRuntime.bindFilePicker(null)
        // 这里**不**暂停 WebView：启动另一个 Activity 时 onPause 先于对方 onStart，
        // 此刻还分不清「被自家沉浸容器盖住」还是「真的退到后台」。暂停判断放在
        // onStop（那时已能按 started 计数区分）。
        // 退出前台同步一次摘要：后台不再轮询，通知内容靠这一次刷新定稿
        HeaderNotificationService.refresh(this)
        super.onPause()
    }

    override fun onStart() {
        super.onStart()
        webView?.resumeTimers()
        com.lifeboard.app.web.SurfaceWebRegistry.onHostStart()
    }

    override fun onStop() {
        com.lifeboard.app.web.SurfaceWebRegistry.onHostStop()
        // onPause 不暂停 JS 定时器：界面退到后台/灭屏后，页面里的轮询、
        // 插件网页动画仍在跑。前台服务让进程不被系统冻结，这份开销会一直持续，
        // 所以完全不可见时显式暂停定时器，回到前台再恢复。
        //
        // pauseTimers 是进程级的：本界面被沉浸页、过盾页盖住时也会走 onStop，
        // 直接暂停会把上层的 WebView 一起冻住（站点启动脚本永远跑不完）。
        // 只有整个应用都没有 started 的 Activity 时才暂停；
        // 进入 onStop 时自己仍被计数，所以 <= 1 表示只剩自己。
        if (AppForegroundGate.startedCount() <= 1) {
            webView?.pauseTimers()
            // 同理：真正不可见时才暂停页面。被自家容器盖住时保持渲染，
            // 否则页面停在最后一帧（进入沉浸页前的覆盖层），容器关闭/最小化
            // 回来时会先画出旧帧，表现为「残留一层页面，点一下才消失」
            // 和「浮标不立刻出现」。
            webView?.onPause()
        }
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        // 主题可能在别处被改过，回到前台时同步系统栏图标明暗
        applySystemBarIconAppearance()
        // 只有界面可见时才允许插件安装弹系统选择器
        RustCoreRuntime.bindFilePicker(filePickerRef)
        // 回到前台刷新常驻通知卡片；关闭设置时这里会顺带停掉服务
        HeaderNotificationService.refresh(this)
        // 回到本界面说明扫码页已经结束；没有待处理回调时复位「扫码中」，
        // 避免扫码页异常退出后扫码入口永久不可用
        if (pendingScanCallback == null && pendingScanError == null) scanActive = false
        webView?.onResume()
        com.lifeboard.app.web.SurfaceWebRegistry.onHostResume()
        // 从系统设置授权回来时重算并覆盖注入值（D10：返回后刷新快照）
        refreshCapabilities()
    }

    /** IO 线程重算快照，算完把最新值推给页面（页面可能还没加载完，注入会在 onPageStarted 再做一次） */
    private fun refreshCapabilities() {
        lifecycleScope.launch(Dispatchers.IO) {
            val snapshot = AndroidCapabilities.snapshotJson(
                this@WebShellActivity,
                BuildConfig.VERSION_NAME,
            )
            capabilitiesJson = snapshot
            withContext(Dispatchers.Main) { injectCapabilities(webView) }
        }
    }

    private fun injectCapabilities(view: WebView?) {
        // 能力快照不是授权，但权限/集成状态仍不应注入外部顶层页面。
        // 首屏 onPageStarted 已标记可信；onPageFinished 负责覆盖注入竞态。
        if (!documentTrusted) return
        val snapshot = capabilitiesJson ?: return
        val literal = BridgeJson.encodeToString(String.serializer(), snapshot)
        view?.evaluateJavascript("window.__lifeboardCapabilities = $literal;", null)
    }

    /** 只注入主 frame：插件 iframe 是不透明 origin，读不到父页面这个变量 */
    private fun injectBridgeToken(view: WebView?) {
        val token = bridgeToken ?: return
        val literal = BridgeJson.encodeToString(String.serializer(), token)
        view?.evaluateJavascript("window.__lifeboardBridgeToken = $literal;", null)
    }

    override fun onDestroy() {
        // 内嵌沉浸页随宿主界面一起收口
        com.lifeboard.app.web.SurfaceWebRegistry.unbindHost(surfaceHost)
        surfaceContainer = null
        // 扫码依赖本 Activity 的 launcher，界面销毁后必须解绑，
        // 否则插件在后台调 ctx.barcode.scan 会命中一个已失效的 launcher
        BarcodeScannerRegistry.bind(null)
        // 挂起的回调随界面一起作废：留着它们会让已取消的调用在销毁后才"成功"
        pendingScanCallback = null
        pendingScanError = null
        scanActive = false
        pendingWebFileCallback?.onReceiveValue(null)
        pendingWebFileCallback = null
        // 备份/恢复的文件选择回调随界面作废，避免结果落到已销毁的 Activity
        pendingSaveCallback = null
        pendingOpenBackupCallback = null
        // 桥的放行材料先作废，再停代理与销毁 WebView
        bridgeToken = null
        documentTrusted = false
        // 皮肤注册绑定在这个 WebView 上：销毁前先确认移除，避免旧会话记录与新实例混淆
        skinInjector?.clearAll()
        skinInjector = null
        skinBackend = null
        com.lifeboard.app.web.SurfaceSkinRuntime.backend = null
        com.lifeboard.app.web.PluginPageRuntime.assets = null
        com.lifeboard.app.web.PluginPageRuntime.runtimeScript = null
        com.lifeboard.app.web.PluginPageRuntime.mediaCall = null
        pluginWebAssets = null
        // 媒体控制器只断开连接；正在播放的会话归前台服务所有，不随界面销毁
        mediaBridge?.shutdown()
        mediaBridge = null
        // 停代理会关 socket 并 join 端口线程（可能等插件 fetch 返回），不能卡主线程（D.2）：
        // 交给代理专用的串行线程执行，lifecycleScope 此时已取消，不能用它
        bridge?.proxy?.let { proxy -> PROXY_EXECUTOR.execute { runCatching { proxy.stop() } } }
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
     *
     * ## 访问控制（1.6）
     *
     * `addJavascriptInterface` 对所有 frame 可见，插件 iframe / `srcdoc` 也能拿到
     * 这个对象。所以每次调用都必须带上主页面令牌；令牌缺失、不匹配或顶层文档
     * 不可信时**直接丢弃、不回包**（D.1）：回包只能经主 frame 的
     * `__lifeboardResolve(id)` 送达，而主页面 id 是递增序号，越权方猜中 id 就能
     * 借「拒绝回包」让主页面的在途调用失败。合法主页面总是带对令牌，不受影响。
     * 已放行调用也会在异步完成后再次校验同一令牌，防止旧文档结果落到新页面的同 id。
     */
    private inner class JsBridge {

        @JavascriptInterface
        fun call(token: String?, id: String, method: String, paramsJson: String?) {
            val application = bridge ?: return
            val expectedToken = bridgeToken
            val trustedDocument = documentTrusted
            val allowed = BridgeAccessGuard.accepts(
                provided = token,
                expected = expectedToken,
                trustedDocument = trustedDocument,
            )
            if (!allowed) {
                // 只记方法名，不记参数与令牌，避免日志泄露
                AppLogger.warn("拒绝未授权的桥调用：$method")
                return
            }
            val scope = lifecycleScope
            scope.launch {
                // 常驻通知开关：这是 Android 平台生命周期操作，不属于 Rust 业务桥；
                // 前端只在 Android 设置页调用，桌面不会走到这里。
                if (method == "app.statusNotification.set") {
                    val enabled = ((parseParams(paramsJson) as? JsonObject)
                        ?.get("enabled") as? JsonPrimitive)?.booleanOrNull ?: true
                    withContext(Dispatchers.Main) {
                        if (enabled) HeaderNotificationService.start(this@WebShellActivity)
                        else HeaderNotificationService.stop(this@WebShellActivity)
                    }
                    deliver(id, "{\"ok\":true}", expectedToken)
                    return@launch
                }
                // Phase 4：本地恢复暂存后由前端触发：重启进程，启动时应用待恢复数据库
                if (method == "app.restart") {
                    val ctx = applicationContext
                    withContext(Dispatchers.Main) {
                        deliver(id, "{\"ok\":true,\"result\":{\"restarting\":true}}", expectedToken)
                        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                            runCatching {
                                val intent = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
                                if (intent != null) {
                                    intent.addFlags(
                                        android.content.Intent.FLAG_ACTIVITY_NEW_TASK or
                                            android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK,
                                    )
                                    val flags = if (android.os.Build.VERSION.SDK_INT >= 23) {
                                        android.app.PendingIntent.FLAG_CANCEL_CURRENT or
                                            android.app.PendingIntent.FLAG_IMMUTABLE
                                    } else {
                                        android.app.PendingIntent.FLAG_CANCEL_CURRENT
                                    }
                                    val pending = android.app.PendingIntent.getActivity(ctx, 0, intent, flags)
                                    val alarm = ctx.getSystemService(android.content.Context.ALARM_SERVICE) as? android.app.AlarmManager
                                    alarm?.set(
                                        android.app.AlarmManager.RTC,
                                        System.currentTimeMillis() + 350,
                                        pending,
                                    )
                                }
                            }
                            android.os.Process.killProcess(android.os.Process.myPid())
                            kotlin.system.exitProcess(0)
                        }, 500)
                    }
                    return@launch
                }
                // 资源卡：PSS 与 GC 依赖 Android 平台 API，固定走 Kotlin
                // （同时登记在 KOTLIN_FALLBACK_METHODS，避免误交给 Rust Core）
                if (method == "system.usage" || method == "system.trim") {
                    val result = withContext(Dispatchers.Default) {
                        if (method == "system.usage") systemUsageJson() else systemTrimJson()
                    }
                    deliver(id, "{\"ok\":true,\"result\":$result}", expectedToken)
                    return@launch
                }
                // 文本导出（主题包/任意大文本）：写 cache 后经系统分享面板交给用户。
                // 不能用剪贴板：主题包动辄数万字符，超出系统剪贴板限制。
                if (method == "text.export") {
                    val params = parseParams(paramsJson) as? JsonObject
                    val fileName = (params?.get("fileName") as? JsonPrimitive)
                        ?.contentOrNull
                        ?.trim()
                        // 只取文件名，防止 `../` 之类路径穿越
                        ?.substringAfterLast('/')
                        ?.substringAfterLast('\\')
                    val mimeType = (params?.get("mimeType") as? JsonPrimitive)
                        ?.contentOrNull
                        ?.trim()
                    val content = (params?.get("content") as? JsonPrimitive)?.contentOrNull
                    val exporter = textFileExporter
                    if (
                        fileName.isNullOrBlank() ||
                        mimeType.isNullOrBlank() ||
                        content == null ||
                        exporter == null ||
                        !exporter.available
                    ) {
                        deliver(
                            id,
                            "{\"ok\":false,\"error\":{\"code\":\"INVALID_PARAMS\"," +
                                "\"message\":\"导出参数不完整或当前平台不支持\"}}",
                            expectedToken,
                        )
                        return@launch
                    }
                    val ok = withContext(Dispatchers.IO) {
                        runCatching { exporter.export(fileName, mimeType, content) }
                            .getOrDefault(false)
                    }
                    withContext(Dispatchers.Main) {
                        deliver(id, "{\"ok\":true,\"result\":$ok}", expectedToken)
                    }
                    return@launch
                }
                // 系统级后台音频（Media3）：播放真源在原生前台服务。
                // Web 发动作、收 `media.state` 事件，不持有解码器。
                if (method.startsWith("media.native.")) {
                    val controller = mediaBridge
                    if (controller == null) {
                        deliver(
                            id,
                            "{\"ok\":false,\"error\":{\"code\":\"MEDIA_UNSUPPORTED\"," +
                                "\"message\":\"当前界面不支持原生播放\"}}",
                            expectedToken,
                        )
                        return@launch
                    }
                    controller.handle(
                        method,
                        parseParams(paramsJson) as? JsonObject,
                    ) { response ->
                        scope.launch(Dispatchers.Main) { deliver(id, response, expectedToken) }
                    }
                    return@launch
                }
                // 多设备同步（M3）：壳层处理，不进核心 Dispatcher。
                // 配置与测试连接不依赖 Rust 核心；执行同步前等核心就绪判定，
                // 回退模式由服务层返回「当前内核不支持同步」，不崩溃。
                if (method.startsWith("sync.")) {
                    val response = withContext(Dispatchers.IO) {
                        // 需要核心能力的同步方法先等就绪判定；纯配置/测试连接不依赖核心
                        if (method in SYNC_CORE_METHODS) rustCoreEnabled.await()
                        syncService?.handle(method, paramsJson, syncFileAccess)
                            ?: SYNC_UNAVAILABLE_RESPONSE
                    }
                    withContext(Dispatchers.Main) { deliver(id, response, expectedToken) }
                    return@launch
                }
                // 沉浸页皮肤（M4）：document-start 注册在平台壳，核心只提供快照校验
                if (method == "surface.skin.set" || method == "surface.skin.clear") {
                    val response = withContext(Dispatchers.IO) {
                        handleSkinCall(method, paramsJson)
                    }
                    withContext(Dispatchers.Main) { deliver(id, response, expectedToken) }
                    return@launch
                }
                // 沉浸页每设备 CA（ECH 方案）：生成/状态/安装引导；协议与证书签发在 Rust 核心
                if (method == "surface.cert.status" || method == "surface.cert.install" ||
                    method == "surface.cert.uninstall"
                ) {
                    val response = withContext(Dispatchers.IO) {
                        runCatching {
                            when (method) {
                                "surface.cert.status" ->
                                    com.lifeboard.app.rust.AndroidSurfaceEch.status(applicationContext).toString()
                                "surface.cert.install" -> {
                                    withContext(Dispatchers.Main) {
                                        com.lifeboard.app.rust.AndroidSurfaceEch.install(applicationContext)
                                    }
                                    com.lifeboard.app.rust.AndroidSurfaceEch.status(applicationContext).toString()
                                }
                                else -> error("Android 请在系统设置中手动移除已安装的用户 CA")
                            }
                        }.fold(
                            onSuccess = { "{\"ok\":true,\"result\":$it}" },
                            onFailure = { error ->
                                "{\"ok\":false,\"error\":{\"code\":\"INTERNAL\",\"message\":" +
                                    "${org.json.JSONObject.quote(error.message ?: "证书操作失败")}}}"
                            },
                        )
                    }
                    deliver(id, response, expectedToken)
                    return@launch
                }
                if (method == "network.diagnose") {
                    val params = parseParams(paramsJson) as? JsonObject
                    fun param(name: String): String =
                        (params?.get(name) as? JsonPrimitive)?.contentOrNull.orEmpty().trim()
                    val kind = param("kind")
                    val pluginId = param("pluginId")
                    val response = withContext(Dispatchers.IO) {
                        runCatching {
                            val store = com.lifeboard.server.platform.AndroidSettingsStore(applicationContext)
                            val key = "pluginNetworkProfiles"
                            val enabled = store.getBoolean("pluginNetworkHttpEnabled", true)
                            val raw = if (enabled && store.contains(key)) store.getString(key) else null
                            when (kind) {
                                "dns" -> com.lifeboard.shared.plugin.js.NetworkDiagnostics.diagnoseDns(
                                    raw, pluginId, param("host"), com.lifeboard.app.rust.AndroidEchTransport,
                                )
                                "http" -> com.lifeboard.shared.plugin.js.NetworkDiagnostics.diagnoseHttp(
                                    raw, pluginId, param("url"), com.lifeboard.app.rust.AndroidEchTransport,
                                )
                                else -> "{\"ok\":false,\"kind\":\"unknown\",\"durationMs\":0,\"errorKind\":\"invalid\"}"
                            }
                        }.getOrElse {
                            val safeKind = if (kind == "dns") "dns" else "http"
                            "{\"ok\":false,\"kind\":\"$safeKind\",\"durationMs\":0,\"errorKind\":\"other\"}"
                        }
                    }
                    deliver(id, "{\"ok\":true,\"result\":$response}", expectedToken)
                    return@launch
                }
                // 内嵌沉浸页：第三方站点带 X-Frame-Options，主 WebView 的 iframe 加载不了，
                // 用同窗口内的原生子 WebView 覆盖层承载。地址由 Rust `plugin.web.page`
                // 解析并校验过一次，这里再按插件 manifest 的白名单复核，宿主不信任前端传入的地址。
                if (method == "surface.container.open") {
                    val params = parseParams(paramsJson) as? JsonObject
                    fun param(name: String): String =
                        (params?.get(name) as? JsonPrimitive)?.contentOrNull.orEmpty().trim()
                    val pluginId = param("pluginId")
                    val instanceId = param("instanceId")
                    val url = param("url")
                    // 皮肤解析快照：由 Web 从 plugin.web.page 拿到，容器据此只读校验并注入
                    val resolutionId = param("resolutionId")
                    val sessionId = param("sessionId")
                    val allowed = withContext(Dispatchers.IO) {
                        surfaceSiteAllowed(applicationContext, pluginId, url)
                    }
                    if (!allowed) {
                        deliver(
                            id,
                            "{\"ok\":false,\"error\":{\"code\":\"INVALID_PARAMS\"," +
                                "\"message\":\"沉浸页地址不合法或未在插件白名单内\"}}",
                            expectedToken,
                        )
                        return@launch
                    }
                    val host = android.net.Uri.parse(url).host?.lowercase()?.trimEnd('.') ?: ""
                    val pluginHost = com.lifeboard.app.web.PluginWebPath.isPluginHost(host)
                    val optionsResult = withContext(Dispatchers.Main) {
                        com.lifeboard.app.web.SurfaceNetworkOptions.forPlugin(applicationContext, pluginId, instanceId)
                    }
                    if (optionsResult.isFailure) {
                        val message = optionsResult.exceptionOrNull()?.message ?: "当前网络方案不支持沉浸页"
                        deliver(
                            id,
                            "{\"ok\":false,\"error\":{\"code\":\"UNSUPPORTED_NETWORK\"," +
                                "\"message\":${org.json.JSONObject.quote(message)}}}",
                            expectedToken,
                        )
                        return@launch
                    }
                    val options = optionsResult.getOrThrow()
                    // 插件包内页是本地拦截资源，不走独立代理/数据目录方案
                    if (pluginHost && options.proxyMode != "system") {
                        deliver(
                            id,
                            "{\"ok\":false,\"error\":{\"code\":\"UNSUPPORTED_NETWORK\"," +
                                "\"message\":\"Android 插件页沉浸视图暂不支持独立代理方案，请改用跟随系统或沿用旧设置\"}}",
                            expectedToken,
                        )
                        return@launch
                    }
                    val opened = withContext(Dispatchers.Main) {
                        com.lifeboard.app.web.SurfaceWebRegistry.open(
                            surfaceHost,
                            com.lifeboard.app.web.SurfaceWebRegistry.OpenRequest(
                                pluginId = pluginId,
                                instanceId = instanceId,
                                url = url,
                                resolutionId = resolutionId,
                                options = options,
                                sessionId = sessionId,
                            ),
                        )
                    }
                    val response = if (opened != null) {
                        buildJsonObject {
                            put("ok", true)
                            put("result", buildJsonObject {
                                put("accepted", true)
                                put("embedded", true)
                                put("reused", opened.reused)
                                put("sessionId", opened.sessionId)
                                put("surfaceId", opened.surfaceId)
                            })
                        }.toString()
                    } else {
                        "{\"ok\":false,\"error\":{\"code\":\"INVALID_PARAMS\"," +
                            "\"message\":\"沉浸页无法打开（参数不合法或已达到最多 ${com.lifeboard.app.web.SurfaceWebRegistry.MAX_SESSIONS} 个会话）\"}}"
                    }
                    deliver(id, response, expectedToken)
                    return@launch
                }
                // 宿主主动关闭沉浸页：按 surfaceId 定向，缺省当前前台；幂等
                if (method == "surface.container.close") {
                    val params = parseParams(paramsJson) as? JsonObject
                    val surfaceId = (params?.get("surfaceId") as? JsonPrimitive)?.contentOrNull
                    val finished = withContext(Dispatchers.Main) {
                        com.lifeboard.app.web.SurfaceWebRegistry.close(surfaceId)
                    }
                    deliver(
                        id,
                        "{\"ok\":true,\"result\":{\"finished\":$finished}}",
                        expectedToken,
                    )
                    return@launch
                }
                // 折叠：按 surfaceId 定向，缺省当前前台；没有容器时幂等
                if (method == "surface.container.minimize") {
                    val params = parseParams(paramsJson) as? JsonObject
                    val surfaceId = (params?.get("surfaceId") as? JsonPrimitive)?.contentOrNull
                    val minimized = withContext(Dispatchers.Main) {
                        com.lifeboard.app.web.SurfaceWebRegistry.minimize(surfaceId)
                    }
                    deliver(
                        id,
                        "{\"ok\":true,\"result\":{\"minimized\":$minimized}}",
                        expectedToken,
                    )
                    return@launch
                }
                // 恢复指定折叠会话为前台（多开切换）
                if (method == "surface.container.show") {
                    val params = parseParams(paramsJson) as? JsonObject
                    val surfaceId = (params?.get("surfaceId") as? JsonPrimitive)?.contentOrNull.orEmpty()
                    val shown = withContext(Dispatchers.Main) {
                        com.lifeboard.app.web.SurfaceWebRegistry.show(surfaceId)
                    }
                    deliver(
                        id,
                        "{\"ok\":true,\"result\":{\"ok\":$shown,\"surfaceId\":${org.json.JSONObject.quote(surfaceId)}}}",
                        expectedToken,
                    )
                    return@launch
                }
                // 宿主读取站点信息（阶段 4）：声明式规格 + 限流；无容器或超限返回错误
                if (method == "surface.read") {
                    val spec = (parseParams(paramsJson) as? JsonObject)
                        ?.get("spec") as? JsonObject
                    if (spec == null) {
                        deliver(
                            id,
                            "{\"ok\":false,\"error\":{\"code\":\"INVALID_PARAMS\"," +
                                "\"message\":\"缺少读取规格\"}}",
                            expectedToken,
                        )
                        return@launch
                    }
                    val payload = withContext(Dispatchers.Main) {
                        com.lifeboard.app.web.SurfaceReadChannel.hostRead(spec.toString())
                    }
                    deliver(id, payload, expectedToken)
                    return@launch
                }
                // `plugin.proxy.*` 固定走 Kotlin（代理监听与持久化在 Kotlin）；
                // 另一组是依赖 Android 平台能力的业务方法（见 KOTLIN_FALLBACK_METHODS）。
                // 两条分支都在 IO 线程执行：同步 FFI 会回调平台能力（含 runBlocking），
                // Kotlin 分支的 `plugin.proxy.configure` 会写文件、绑 socket、join 线程（D.2）
                val response = withContext(Dispatchers.IO) {
                    // 核心就绪前到达的调用在此挂起等待判定（D.4），不占主线程。
                    // 不可用时直接返回错误：没有 Kotlin 业务回退，避免同一功能两套实现。
                    val useRust = !method.startsWith("plugin.proxy.") &&
                        method !in KOTLIN_FALLBACK_METHODS
                    if (useRust) {
                        if (!rustCoreEnabled.await()) {
                            return@withContext CORE_UNAVAILABLE_RESPONSE
                        }
                        val response =
                            RustCoreRuntime.call(method, paramsJson) ?: CORE_UNAVAILABLE_RESPONSE
                        // Rust 只管业务数据；提醒闹钟与无障碍规则缓存属于 Android 平台状态，
                        // 写入成功后必须在这里补一次联动，否则新任务不会有提醒、规则改了不生效（R1/R2）
                        RustPlatformSync.afterMutation(
                            this@WebShellActivity,
                            method,
                            paramsJson,
                            response,
                        )
                        response
                    } else {
                        application.handle(method, parseParams(paramsJson))
                    }
                }
                // 插件卸载/清数据/启停，以及撤销皮肤授权后，旧皮肤注册不能再对同 origin 生效（M4/M5）；
                // 与核心的快照失效同一时机清理，不解析响应内容，失败也无副作用
                if (method == "plugin.uninstall" ||
                    method == "plugin.clearData" ||
                    method == "plugin.enabled" ||
                    method == "surface.skin.auth.revoke"
                ) {
                    withContext(Dispatchers.Main) { skinInjector?.clearAll() }
                }
                // 回包 evaluateJavascript 必须在主线程；若期间发生导航，丢弃旧页面结果
                withContext(Dispatchers.Main) {
                    deliver(id, response, expectedToken)
                }
            }
        }

        /**
         * 站点容器地址校验：http(s) + 命中插件 manifest 的 `httpAllowlist`。
         *
         * 与 Rust `validate_surface_url` 同一口径（域名或 `*.域名`），并额外要求
         * 插件当前仍被信任——撤销信任后旧页面仍可能发起调用，必须在开窗前挡住。
         */
        private fun surfaceSiteAllowed(
            context: android.content.Context,
            pluginId: String,
            rawUrl: String,
        ): Boolean {
            if (pluginId.isBlank()) return false
            val uri = runCatching { java.net.URI(rawUrl.trim()) }.getOrNull() ?: return false
            val scheme = uri.scheme?.lowercase() ?: return false
            if (scheme != "http" && scheme != "https") return false
            if (uri.userInfo != null) return false
            val host = uri.host?.lowercase()?.trimEnd('.') ?: return false
            if (host.isEmpty()) return false
            val loaded = com.lifeboard.server.plugin.js.JsPluginLoader.find(context, pluginId)
                ?: return false
            if (!loaded.trusted) return false
            // 包内页：只允许本插件目录下的资源，路径解析规则与静态服务一致
            if (host == com.lifeboard.app.web.PluginWebPath.HOST) {
                return com.lifeboard.app.web.PluginPageServer.pluginIdOf(uri.path) == pluginId
            }
            val manifest = (loaded.archive as? com.lifeboard.shared.plugin.js.JsPluginPackageInfo)
                ?.manifest ?: return false
            return manifest.httpAllowlist.any { entry ->
                val rule = entry.lowercase().trim()
                if (rule.startsWith("*.")) host.endsWith(rule.substring(1)) else host == rule
            }
        }

        /**
         * `surface.skin.set/clear` 的平台实现（M4）。
         *
         * 流程刻意与桌面 `skin.rs` 对齐：
         * 1. 核心 `surface.skin.plan` 校验快照、信任、包摘要与逐 origin 授权；
         * 2. 本层用 manifest 重新算出的声明摘要复核，并读取包内 `surface/` 资源；
         * 3. 通过 `WebViewCompat` 按具体 origin 注册 document-start 脚本。
         *
         * 任何一步不成立都返回 `inactive + safeToNavigate=true`，页面按普通沉浸页打开；
         * 注册失败也不阻断导航——没有脚本落地就不存在需要清理的旧注册。
         */
        private suspend fun handleSkinCall(method: String, paramsJson: String?): String {
            val resolutionId = (parseParams(paramsJson) as? JsonObject)
                ?.get("resolutionId")
                ?.let { (it as? JsonPrimitive)?.contentOrNull }
                ?.trim()
                .orEmpty()
            val injector = skinInjector

            if (method == "surface.skin.clear") {
                val outcome = if (injector == null) {
                    AndroidSkinInjector.ClearOutcome(true, true, null)
                } else {
                    withContext(Dispatchers.Main) {
                        injector.clear(resolutionId.ifEmpty { null })
                    }
                }
                return buildJsonObject {
                    put("ok", true)
                    put("result", buildJsonObject {
                        put("cleared", outcome.cleared)
                        put("safeToNavigate", outcome.safeToNavigate)
                        outcome.reason?.let { put("reason", it) }
                    })
                }.toString()
            }

            if (resolutionId.isEmpty()) {
                return skinError("SKIN_BAD_REQUEST", "缺少 resolutionId")
            }
            if (injector == null || !injector.supported) {
                return skinInactive("当前 WebView 不支持 document-start 注入，已按普通页面打开")
            }
            if (!rustCoreEnabled.await()) {
                return skinInactive("当前内核不支持皮肤注入，已按普通页面打开")
            }
            val planEnvelope = RustCoreRuntime.call(
                "surface.skin.plan",
                buildJsonObject { put("resolutionId", resolutionId) }.toString(),
            ) ?: return skinInactive("核心不可用，已按普通页面打开")
            val plan = (runCatching { Json.parseToJsonElement(planEnvelope) }.getOrNull() as? JsonObject)
                ?.get("result") as? JsonObject
                ?: return skinInactive("页面解析已失效，请重新进入")
            if ((plan["state"] as? JsonPrimitive)?.contentOrNull != "ready") {
                // 核心已给出可展示原因（未授权/包变化/快照失效），原样透传
                return buildJsonObject {
                    put("ok", true)
                    put("result", plan)
                }.toString()
            }
            val pluginId = (plan["pluginId"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val origin = (plan["origin"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val digest = (plan["skinDeclarationDigest"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val assets = skinBackend?.surfaceSkin(pluginId)
                ?: return skinInactive("皮肤资源不可读，已按普通页面打开")
            if (assets.digest != digest) {
                return skinInactive("皮肤声明已变化，请重新进入")
            }
            if (origin.isEmpty()) {
                return skinInactive("页面 origin 缺失，已按普通页面打开")
            }
            val outcome = withContext(Dispatchers.Main) {
                injector.activate(resolutionId, origin, assets.script, assets.style)
            }
            return skinSetResult(outcome)
        }

        private fun skinSetResult(outcome: AndroidSkinInjector.SetOutcome): String =
            buildJsonObject {
                put("ok", true)
                put("result", buildJsonObject {
                    put("state", outcome.state)
                    put("safeToNavigate", outcome.safeToNavigate)
                    outcome.reason?.let { put("reason", it) }
                })
            }.toString()

        private fun skinInactive(reason: String): String =
            skinSetResult(AndroidSkinInjector.SetOutcome("inactive", true, reason))

        private fun skinError(code: String, message: String): String =
            buildJsonObject {
                put("ok", false)
                put("error", buildJsonObject {
                    put("code", code)
                    put("message", message)
                })
            }.toString()

        /**
         * 能力快照的同步入口（D10）。
         *
         * 跑在 WebView 的 JavaBridge 线程，不是主线程，算一次即可；
         * 有缓存就直接返回，保证页面首屏读到的与注入值一致。
         * 与其他桥方法一样要求主页面令牌（D.5）：快照虽不含业务权限，但会暴露
         * 监听、无障碍等宿主能力状态，不应让插件 iframe / 外站页面读到。未授权
         * 返回 null，不抛 JS 异常，前端回落到页面加载前注入的静态快照。
         */
        @JavascriptInterface
        fun capabilities(token: String?): String? {
            val allowed = BridgeAccessGuard.accepts(
                provided = token,
                expected = bridgeToken,
                trustedDocument = documentTrusted,
            )
            if (!allowed) return null
            capabilitiesJson?.let { return it }
            val snapshot = AndroidCapabilities.snapshotJson(
                this@WebShellActivity,
                BuildConfig.VERSION_NAME,
            )
            // 导航后旧文档晚到的读取不能把新页面的缓存写坏：只在校验仍通过时缓存
            if (BridgeAccessGuard.accepts(token, bridgeToken, documentTrusted)) {
                capabilitiesJson = snapshot
            }
            return snapshot
        }

        /** 资源卡：Android 侧采样（PSS + Java 堆），口径与前端 `SystemUsageDto` 对齐 */
        @Suppress("DEPRECATION")
        private fun systemUsageJson(): String {
            val memory = Debug.MemoryInfo()
            Debug.getMemoryInfo(memory)
            val runtime = Runtime.getRuntime()
            val heapUsedMb = (runtime.totalMemory() - runtime.freeMemory()) / MB
            val heapMaxMb = runtime.maxMemory() / MB
            val totalMb = memory.totalPss / 1024L
            val nativeMb = memory.nativePss / 1024L
            return buildJsonObject {
                put("platform", "android")
                put("totalMb", totalMb)
                put("appMb", totalMb)
                put("renderMb", 0)
                put("gpuMb", 0)
                put("cpuPercent", JsonNull)
                put("heapUsedMb", heapUsedMb)
                put("heapMaxMb", heapMaxMb)
                put("threads", Thread.activeCount())
                put("uptimeSec", SystemClock.elapsedRealtime() / 1000)
                put("sampledAt", System.currentTimeMillis())
                putJsonArray("processes") {
                    add(buildJsonObject {
                        put("label", "Java 堆")
                        put("pid", Process.myPid())
                        put("mb", heapUsedMb)
                        put("kind", "heap")
                    })
                    add(buildJsonObject {
                        put("label", "Native")
                        put("pid", Process.myPid())
                        put("mb", nativeMb)
                        put("kind", "heap")
                    })
                    add(buildJsonObject {
                        put("label", "Android 进程总计")
                        put("pid", Process.myPid())
                        put("mb", totalMb)
                        put("kind", "heap")
                    })
                }
            }.toString()
        }

        /** 资源卡：触发一次 Java 堆回收，返回前后 PSS 差值 */
        @Suppress("DEPRECATION")
        private fun systemTrimJson(): String {
            fun pssMb(): Long {
                val memory = Debug.MemoryInfo()
                Debug.getMemoryInfo(memory)
                return memory.totalPss / 1024L
            }
            val before = pssMb()
            Runtime.getRuntime().gc()
            System.runFinalization()
            val after = pssMb()
            return buildJsonObject {
                put("supported", true)
                put("beforeMb", before)
                put("afterMb", after)
                put("freedMb", (before - after).coerceAtLeast(0))
                putJsonArray("actions") { add(JsonPrimitive("gc")) }
                put("note", "已触发 Java 堆回收，WebView native 内存不受影响")
            }.toString()
        }

        private fun parseParams(json: String?): JsonElement? {
            if (json.isNullOrBlank() || json == "null") return null
            return runCatching { BridgeJson.parseToJsonElement(json) }.getOrNull()
        }

        /** 用 JSON 字符串字面量拼 JS，避免引号/换行把脚本拼坏 */
        private fun deliver(id: String, response: String, expectedToken: String?) {
            // 主线程执行时导航回调也在主线程，校验与 evaluateJavascript 之间不会被插入。
            if (!documentTrusted || expectedToken.isNullOrBlank() || bridgeToken != expectedToken) return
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
     * 把 `http://127.0.0.1:18412/...` 映射到 `assets/web/...`。
     *
     * 只处理这个 host+port，其它请求（比如插件自己发起的）原样放行。
     */
    private inner class AssetClient : WebViewClient() {

        override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
            super.onPageStarted(view, url, favicon)
            // 每次导航都重置就绪标记；只有入口页（host + path 精确匹配）才是可信文档
            if (isEntryUrl(url)) {
                pageReady = false
                // 新文档的 CSS 变量归零，等 onPageFinished 或下一次 inset 回调重注入
                lastInsetsCss = null
                // 主文档换代：旧皮肤注册必须清掉，否则刷新后同 origin 仍会执行旧脚本。
                // 这里只动 document-start 注册，不碰页面里的 DOM。
                skinInjector?.clearAll()
                documentTrusted = true
                bridgeToken = BridgeAccessGuard.newToken()
                injectBridgeToken(view)
                injectCapabilities(view)
            } else {
                // 任何非入口页（含外部导航）：令牌立即作废，主 frame 也不再可信
                pageReady = false
                documentTrusted = false
                bridgeToken = null
            }
        }

        /**
         * 外部导航一律拦住（1.6）。
         *
         * WebView 是应用界面，不是浏览器：把 `lifeboardNative` 暴露给任意外站页面
         * 就是在给远程页面开放本地业务桥。插件 iframe 没有
         * `allow-top-navigation`，本项目也没有「打开外链」的产品需求。
         */
        override fun shouldOverrideUrlLoading(
            view: WebView?,
            request: WebResourceRequest,
        ): Boolean {
            if (!request.isForMainFrame) return false
            if (request.url.host == HOST && request.url.port == PORT) return false
            return true
        }

        override fun onPageFinished(view: WebView?, url: String?) {
            super.onPageFinished(view, url)
            // 入口页加载完，前端桥已注入，可以安全地推待处理的跳转（M9）
            if (isEntryUrl(url) && documentTrusted) {
                // onPageStarted 时文档可能尚未创建，那次注入会丢；这里对同一令牌补注一次
                // （evaluateJavascript 只作用于主 frame，插件 iframe 拿不到）
                injectBridgeToken(view)
                injectCapabilities(view)
                pageReady = true
                // 首帧加载完成后补一次安全区注入（导航期间那次可能因文档未建而丢失）
                lastInsetsCss = null
                applySafeAreaInsets()
                flushPendingRoute()
            }
        }

        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest,
        ): WebResourceResponse? {
            val url = request.url
            // 插件网页：与桌面 `lbplugin` 协议同一套路径/白名单规则（见 [PluginWebPath]）。
            // 不接管的话请求会落到 127.0.0.1:80，前端只能看到 ERR_CONNECTION_REFUSED
            if (url.scheme == "http" && PluginWebPath.isPluginHost(url.host)) {
                return com.lifeboard.app.web.PluginPageServer.serve(url.path)
            }
            if (url.scheme != "http" || url.host != HOST || url.port != PORT) return null

            val path = WebAssetPath.normalizePath(url.toString())
            if (path.contains("..")) return notFound(path)

            return try {
                val stream = assets.open("web$path")
                WebResourceResponse(
                    WebAssetPath.bareMime(path),
                    if (WebAssetPath.isText(path)) "utf-8" else null,
                    200,
                    "OK",
                    mapOf("Cache-Control" to "no-store"),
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

        /**
         * 插件网页（`http://lbplugin.localhost/...`）已抽到 [com.lifeboard.app.web.PluginPageServer]：
         * 独立站点容器加载包内页时也要用同一套规则，不能各写一份。
         */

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
        /** 外观偏好键，与 Web 端 `store/appearance.ts` 的 KEY_MODE 一致 */
        const val KEY_THEME_MODE = "theme_mode"

        /** 资源卡换算：字节 → MB */
        const val MB = 1024L * 1024L

        /**
         * 宿主页固定为回环 http：`127.0.0.1` 属安全上下文，且不会把插件的局域网 http
         * 子框架判成混合内容；端口固定以保证 origin 稳定（localStorage 与 Cookie 归属不变）。
         */
        const val HOST = "127.0.0.1"
        const val PORT = 18412
        const val START_URL = "http://$HOST:$PORT/index.html"
        const val JS_OBJECT = "lifeboardNative"

        /**
         * 只有 Android 平台能提供、Rust Core 侧没有对应能力的方法。
         *
         * 这里**不是**「Rust 还没迁完」的临时名单，而是平台边界：
         * 图标、系统设置跳转、提醒闹钟、日志/主题包导出与分享面板、扫码拉起 Activity、
         * PSS/GC 读数、IPC 调试——Rust 侧只有写死的安全默认值，且没有可注入的平台回调。
         *
         * 维护规则：只允许加入「Rust 侧确实无法实现」的方法。凡是 Rust 已有等价实现
         * （例如 `panel.chart.data`）必须走 Rust，不得登记在这里，否则同一份数据
         * 会出现两套计算口径。补齐 Rust 能力后要从这里删除对应项。
         *
         * 已知待补齐项：`panel.metric.sources` / `panel.chart.sources` 在 Rust 侧
         * 只列「已有数据」的源，不会列「插件已声明但还没采集」的源；补上声明源后删除。
         */
        val KOTLIN_FALLBACK_METHODS = setOf(
            "panel.overview",
            "panel.metric.sources",
            "panel.chart.sources",
            "trend.page",
            "remind.status",
            "remind.test",
            "app.icon",
            "app.native.status",
            "app.native.open",
            "panel.sourceHealth.open",
            "log.export",
            // 主题包等大文本落文件：依赖 Android 分享面板，属平台能力
            "text.export",
            "app.ipc.debug",
            // 资源卡：PSS/GC 依赖 Android API，由 WebShellActivity 直接处理
            "system.usage",
            "system.trim",
            // 扫码（QCBookLog M1）需要拉起 Activity 并等回调，属平台能力；
            // Rust Core 补上相机桥之前固定走 Kotlin，否则默认 Rust 模式下扫码会 404
            "barcode.scan",
            // 「app.tasks」已不再回退：Rust Core 侧已有真实任务表（插件回补等），
            // 继续走 Kotlin 会让任务环永远读不到这些任务。
        )

        /** 插件通知 payload 前缀，与 `JsPluginContextBridge` 的 `plugin:<id>` 对应 */
        const val PLUGIN_PAYLOAD_PREFIX = "plugin:"

        /** Rust 核心已启用但单次调用拿不到句柄（理论上只在释放瞬间出现） */
        const val CORE_UNAVAILABLE_RESPONSE =
            "{\"ok\":false,\"error\":{\"code\":\"CORE_UNAVAILABLE\"," +
                "\"message\":\"Rust 核心不可用\"}}"

        /** 同步服务尚未装配（理论上只在 Activity 销毁瞬间出现） */
        const val SYNC_UNAVAILABLE_RESPONSE =
            "{\"ok\":false,\"error\":{\"code\":\"SYNC_UNAVAILABLE\"," +
                "\"message\":\"当前内核不支持同步\"}}"

        /** 依赖 Rust 核心（导出/合并/落地）的同步方法；调用前先等核心就绪 */
        val SYNC_CORE_METHODS = setOf(
            "sync.run",
            "sync.backup",
            "sync.backups.list",
            "sync.restore",
            "sync.backup.local",
            "sync.restore.local",
        )

        /** 入口页路径；与 [HOST] 一起精确判定顶层文档是否可信（D.5） */
        const val ENTRY_PATH = "/index.html"

        /**
         * 代理启停的串行线程（进程级）。
         *
         * `stop()` 会 join 端口线程，不能放主线程；onDestroy 时 lifecycleScope 已取消，
         * 也不能用它。单线程保证「旧实例停 → 新实例恢复」按提交顺序执行。
         */
        val PROXY_EXECUTOR: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "lifeboard-proxy-lifecycle").apply { isDaemon = true }
        }

        /** 只认 `http://127.0.0.1:18412/index.html`（忽略 query 与 hash） */
        fun isEntryUrl(url: String?): Boolean {
            if (url == null) return false
            val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return false
            return uri.scheme == "http" &&
                uri.host == HOST &&
                uri.port == PORT &&
                uri.userInfo == null &&
                uri.path == ENTRY_PATH
        }
    }
}
