package com.lifeboard.desktop.web

import com.lifeboard.desktop.DesktopPlatformDependencies
import com.lifeboard.desktop.DesktopStartup
import com.lifeboard.desktop.tray.DesktopTray
import com.lifeboard.desktop.window.WindowStateStore
import com.lifeboard.desktop.windowIcon
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.WindowPlacement
import androidx.compose.ui.window.WindowPosition
import androidx.compose.ui.window.WindowState
import com.lifeboard.desktop.DesktopApplicationAssembly
import com.lifeboard.shared.bridge.ApplicationBridge
import com.lifeboard.shared.bridge.BridgeJson
import com.lifeboard.shared.platform.PlatformDependencies
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.builtins.serializer
import me.friwi.jcefmaven.CefAppBuilder
import me.friwi.jcefmaven.MavenCefAppHandlerAdapter
import org.cef.CefApp
import org.cef.CefClient
import org.cef.CefSettings
import org.cef.browser.CefBrowser
import org.cef.browser.CefMessageRouter
import org.cef.handler.CefDisplayHandlerAdapter
import org.cef.handler.CefLifeSpanHandlerAdapter
import org.cef.handler.CefLoadHandlerAdapter
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import javax.swing.JFrame
import javax.swing.SwingUtilities
import javax.swing.Timer
import javax.swing.WindowConstants
import java.awt.BorderLayout
import java.awt.Dimension
import java.awt.event.WindowAdapter
import java.awt.event.WindowEvent
import kotlin.system.exitProcess

/**
 * 桌面端 Web 外壳（M2）：`JFrame` + JCEF 全屏铺满，页面由本机回环 HTTP 提供。
 *
 * ## 与 Compose 壳的关系
 *
 * 由 `-Dlifeboard.ui=web`（或环境变量 `LIFEBOARD_UI=web`）选择。**不是**运行时
 * 热切换：两套壳各自持有自己的依赖与窗口，同进程里并存只会互相抢托盘与定时器。
 *
 * 初始化失败（最常见是原生库拉取失败）时返回 false，由 `Main` 回落到 Compose 壳——
 * 用户至少还能用上应用，而不是对着一行异常发呆。
 */
object WebShell {

    /**
     * 打开 Web 壳。
     *
     * @return true 表示窗口已创建（AWT 事件循环接管）；false 表示初始化失败，
     *   调用方应回落到 Compose 壳
     */
    fun launch(): Boolean {
        val deps = DesktopPlatformDependencies.create()
        // 业务核心与代理走唯一装配工厂（Phase 1.1）：旧壳与新 Tauri 核心共用，
        // 差别只在注入的 DesktopShellCapabilities
        val core = DesktopApplicationAssembly.build(deps)
        val bridge = core.bridge
        val window = WebShellWindow(bridge, deps)
        return try {
            // Swing/JCEF 的组件树必须在 EDT 上创建。直接在当前 main 线程建
            // JFrame 与原生浏览器窗口时，页面能渲染，但鼠标消息进不到渲染进程
            // （点任何按钮都没反应），且不会有任何异常提示
            javax.swing.SwingUtilities.invokeAndWait { window.open() }
            true
        } catch (e: Throwable) {
            System.err.println("[LifeBoard] Web 壳初始化失败，回落到 Compose 壳：${e.message}")
            e.printStackTrace()
            runCatching { javax.swing.SwingUtilities.invokeAndWait { window.dispose() } }
            false
        }
    }

    /**
     * JCEF 初始化。
     *
     * 原生库落在 `~/.lifeboard/jcef`：安装目录（Program Files）通常不可写，
     * 且升级时会被整个替换。原生包已随依赖分发，这里只做解压。
     *
     * @param onContextInitialized CEF 上下文就绪后的回调。
     *   导航必须等这个时机：浏览器对象在上下文就绪前发起的 `loadURL`
     *   会被静默丢弃，表现是「一直停在 about:blank」。
     */
    internal fun buildCefApp(onContextInitialized: () -> Unit): CefApp {
        val builder = CefAppBuilder()
        builder.setInstallDir(File(System.getProperty("user.home"), ".lifeboard/jcef"))
        builder.setProgressHandler { progress, percent ->
            // percent 是 0..100 的百分数，不要再乘 100
            println("[LifeBoard] JCEF ${progress.name} ${percent.toInt()}%")
        }
        builder.cefSettings.log_severity = CefSettings.LogSeverity.LOGSEVERITY_WARNING
        // 离屏渲染（OSR）：浏览器不创建原生子窗口，画面由 CEF 画到 JOGL 的 GLCanvas 上，
        // 鼠标/键盘由 Swing 派发后转发给 CEF。窗口化模式在本机（150% 缩放 + 远程桌面）
        // 下原生子窗口收不到鼠标消息，表现为「页面能渲染但点任何地方都没反应」
        builder.cefSettings.windowless_rendering_enabled = true
        // 只有一个页面，不需要 Chromium 预留的备用渲染进程：省 30~60MB
        builder.addJcefArgs("--disable-features=SpareRendererForSitePerProcess")
        System.getProperty("lifeboard.shell.debugPort")?.toIntOrNull()?.let {
            builder.cefSettings.remote_debugging_port = it
        }

        builder.setAppHandler(object : MavenCefAppHandlerAdapter() {
            override fun onContextInitialized() {
                onContextInitialized()
            }
        })
        return builder.build()
    }
}

/**
 * 一个 Web 壳窗口及其 JCEF 生命周期。
 *
 * 抽成类而不是在 `launch()` 里铺一段过程代码：关闭时要把「浏览器 → 路由 → 客户端
 * → CefApp → 业务 scope」按顺序拆掉，顺序错了会在退出时冒一堆
 * `NativeMethod` 相关的堆栈；用字段持有各环节才能保证只拆一次、拆的顺序可控。
 */
internal class WebShellWindow(
    private val bridge: ApplicationBridge,
    private val deps: PlatformDependencies,
) {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val closed = AtomicBoolean(false)

    /** 窗口几何持久化（S6）：与 Compose 壳共用同一套键 */
    private val windowStateStore = WindowStateStore(deps.settings)

    /** 常驻托盘（S6）：关窗隐藏而不是退出；建不起来时回退「关窗即退出」 */
    private var tray: DesktopTray? = null

    /** CEF 上下文是否已就绪；scheme handler 只能在这之后注册 */
    private val contextReady = AtomicBoolean(false)

    /** 是否已经导航到真正的页面（初始是 about:blank，见 [open]） */
    private var navTimer: Timer? = null
    /** 导航尝试次数上限，配合 [navTimer] 做有限次补偿 */
    private var navAttempts = 0
    private val navMaxAttempts = 20

    private var cefApp: CefApp? = null
    private var client: CefClient? = null
    private var router: CefMessageRouter? = null
    private var browser: CefBrowser? = null
    /** 静态资源服务；窗口打开期间常驻，关闭时停掉 */
    private var assetServer: WebAssetServer? = null
    private var frame: JFrame? = null
    private var selfTestTimer: Timer? = null

    /** 自检模式：把 `app.info` 的结果写到这个文件后退出（见类注释） */
    private val selfTestFile: File? = System
        .getProperty("lifeboard.shell.selftest")
        ?.takeIf { it.isNotBlank() }
        ?.let(::File)

    fun open() {
        // 提醒重排、自动刷新、屏幕时长采样与界面无关，Web 壳同样需要
        DesktopStartup.runOnce()

        // 先建浏览器（about:blank），等 CEF 上下文就绪后再导航：
        // 上下文就绪前发起的 loadURL 会被静默丢弃，表现是一直观在 about:blank
        // 静态资源走本机回环 HTTP（见 WebAssetServer 的类注释）：
        // JCEF 135 的自定义 scheme 会把 HTML 当纯文本渲染，React 挂不上
        assetServer = WebAssetServer()
        val app = WebShell.buildCefApp {
            contextReady.set(true)
            navigateIfPossible()
        }
        cefApp = app

        val cefClient = app.createClient()
        client = cefClient

        val messageRouter = CefMessageRouter.create(WebBridgeHandler(bridge, scope))
        router = messageRouter
        cefClient.addMessageRouter(messageRouter)

        cefClient.addDisplayHandler(object : CefDisplayHandlerAdapter() {
            override fun onConsoleMessage(
                // JCEF 按浏览器 id 反查 Java 对象，查不到时这些回调会收到 null，
                // 声明成可空，否则每个 console.log 都会在 EDT 上抛一次空指针
                browser: CefBrowser?,
                level: CefSettings.LogSeverity,
                message: String,
                source: String,
                line: Int,
            ): Boolean {
                // 前端在壳里没有可见的控制台，转发到进程输出，排查时才有线索
                println("[web] $message")
                if (message.startsWith(SELFTEST_PREFIX)) {
                    onSelfTestResult(message.removePrefix(SELFTEST_PREFIX))
                }
                return false
            }
        })

        cefClient.addLoadHandler(object : CefLoadHandlerAdapter() {
            override fun onLoadEnd(browser: CefBrowser?, frame: org.cef.browser.CefFrame?, httpStatusCode: Int) {
                if (selfTestFile == null || frame?.isMain != true) return
                // about:blank 也会触发 onLoadEnd，自检只对真正的页面跑一次
                val start = assetServer?.startUrl ?: return
                val url = browser?.url ?: return
                if (!url.startsWith(start.substringBefore("index.html"))) return
                // 用 cefQuery 直调桥：这正是前端 `bridge.call` 走的通道，
                // 能验证「静态资源 + 路由 + 分发 + Service」整条链路
                browser.executeJavaScript(SELFTEST_SCRIPT, url, 0)
            }

            override fun onLoadError(
                browser: CefBrowser?,
                frame: org.cef.browser.CefFrame?,
                errorCode: org.cef.handler.CefLoadHandler.ErrorCode?,
                errorText: String?,
                failedUrl: String?,
            ) {
                // 白屏时这是唯一能看出来的线索，必须转发到进程输出
                System.err.println("[LifeBoard] 页面加载失败：$errorCode $errorText $failedUrl")
            }
        })

        cefClient.addLifeSpanHandler(object : CefLifeSpanHandlerAdapter() {
            /**
             * 原生浏览器真正创建完成的时机。
             *
             * `loadURL` 在此之前调用会被静默丢弃（窗口化渲染下浏览器对象要等
             * native window 建好才存在），表现就是「一直停在 about:blank，
             * 既没有加载成功也没有加载失败」。这里再触发一次导航，
             * 由 [navigated] 保证只执行一次。
             */
            override fun onAfterCreated(browser: CefBrowser?) {
                navigateIfPossible()
            }
        })

        // 自实现的离屏浏览器（见 ImageOsrBrowsers 的注释）：自带渲染与输入转发，
        // 不依赖 JOGL，也不会创建吃鼠标消息的原生子窗口
        val cefBrowser: CefBrowser = org.cef.browser.ImageOsrBrowsers.create(cefClient, "about:blank")
        browser = cefBrowser
        // 不在这里 createImmediately：此刻组件还没进入可见层级、没有 AWT 尺寸，
        // 原生窗口会按默认尺寸创建，之后窗口变大也不会跟随——
        // 表现是页面只画在左上角，下方空白且点击无响应。等窗口显示后再创建。

        // 宿主事件 → 页面：与前端 `bridge.on` 对接（M7）。
        // 没有订阅者时事件总线直接丢弃，这里不必判断页面是否已加载。
        scope.launch {
            bridge.eventBus.events.collect { event ->
                val target = browser ?: return@collect
                val name = BridgeJson.encodeToString(String.serializer(), event.event)
                val payload = event.payload?.toString() ?: "null"
                SwingUtilities.invokeLater {
                    runCatching {
                        target.executeJavaScript(
                            "window.__lifeboardEmit && window.__lifeboardEmit($name, $payload)",
                            target.url,
                            0,
                        )
                    }
                }
            }
        }

        val window = JFrame("LifeBoard")
        frame = window
        window.defaultCloseOperation = WindowConstants.DO_NOTHING_ON_CLOSE
        window.contentPane.add(cefBrowser.uiComponent, BorderLayout.CENTER)
        restoreGeometry(window)
        window.addWindowListener(object : WindowAdapter() {
            override fun windowClosing(e: WindowEvent?) {
                // 托盘可用时只隐藏：关窗不等于「不要再被提醒」，进程留在托盘继续跑调度。
                // 托盘建不起来必须退回退出，否则窗口藏了就再也叫不回来
                val current = tray
                if (current != null && current.available) {
                    window.isVisible = false
                } else {
                    close(0)
                }
            }
        })
        windowIcon()?.let { window.iconImage = it }
        window.isVisible = true

        // 托盘与通知点击（S6）：都要把窗口唤回前台
        tray = DesktopTray(
            tooltip = "LifeBoard",
            onShow = { SwingUtilities.invokeLater { showWindow() } },
            onExit = { close(0) },
        ).also { it.install() }
        deps.notifier.setOnNotificationClick {
            SwingUtilities.invokeLater { showWindow() }
        }
        // 让浏览器组件拿到键盘焦点：离屏模式没有原生子窗口抢焦点，键盘直接进 Swing
        SwingUtilities.invokeLater {
            window.requestFocus()
            cefBrowser.uiComponent.requestFocusInWindow()
        }

        navigateIfPossible()
        // 首次 loadURL 可能被丢弃，启动补偿轮询；进入目标页后由 navigateIfPossible 自行停掉
        navTimer = Timer(1000) { navigateIfPossible() }.apply {
            isRepeats = true
            start()
        }

        // 自检不能无限等：CEF 起不来时命令本身要能结束
        if (selfTestFile != null) {
            selfTestTimer = Timer(SELFTEST_TIMEOUT_MS) {
                System.err.println("[LifeBoard] selftest 超时")
                close(3)
            }.apply {
                isRepeats = false
                start()
            }
        }
    }

    /**
     * 上下文就绪 + 浏览器已创建时才导航。
     *
     * 原生浏览器可能在 CEF 上下文就绪之前就被建出来，此时 `loadURL` 会被
     * **静默丢弃**——既没有成功也没有失败，页面停在 about:blank。
     * 所以这里不假设「一次就成」，由 [navTimer] 反复确认：地址没到目标页
     * 就再发起一次，最多 [navMaxAttempts] 次。
     */
    private fun navigateIfPossible() {
        if (!contextReady.get()) return
        val target = browser ?: return
        val url = assetServer?.startUrl ?: return
        if (target.url.startsWith(url.substringBefore("/index.html"))) {
            navTimer?.stop()
            return
        }
        if (navAttempts >= navMaxAttempts) {
            navTimer?.stop()
            System.err.println("[LifeBoard] 页面导航未生效，最后地址：${target.url}")
            return
        }
        navAttempts++
        target.loadURL(url)
    }

    /** 释放所有资源；重复调用无副作用 */
    fun dispose() {
        close(0)
    }

    /**
     * 恢复上次的窗口几何（S6）。
     *
     * `WindowStateStore` 存的是 dp，JFrame 要像素，按当前屏幕缩放换算。
     * 没有记录时它会返回默认的 1280×800 + 居中，与新装用户的表现一致。
     */
    private fun restoreGeometry(window: JFrame) {
        val restored = runCatching { windowStateStore.restore() }.getOrNull() ?: return
        val scale = runCatching { window.graphicsConfiguration.defaultTransform.scaleX }
            .getOrDefault(1.0)
        // 尺寸仍要落在屏幕可用区内：720p 屏上 1280×800 会被裁掉底部
        val work = java.awt.GraphicsEnvironment.getLocalGraphicsEnvironment().maximumWindowBounds
        window.minimumSize = Dimension(minOf(960, work.width), minOf(640, work.height))
        window.setSize(
            minOf((restored.size.width.value * scale).toInt(), work.width),
            minOf((restored.size.height.value * scale).toInt(), work.height),
        )
        val position = restored.position
        if (position is WindowPosition.Absolute) {
            window.setLocation(
                (position.x.value * scale).toInt(),
                (position.y.value * scale).toInt(),
            )
        } else {
            window.setLocationRelativeTo(null)
        }
        if (restored.placement == WindowPlacement.Maximized) {
            window.extendedState = java.awt.Frame.MAXIMIZED_BOTH
        }
    }

    /** 退出前保存窗口几何（S6）：最大化只记布尔，不记被撑大的尺寸 */
    private fun saveGeometry() {
        val current = frame ?: return
        runCatching {
            val scale = current.graphicsConfiguration.defaultTransform.scaleX
            val maximized =
                (current.extendedState and java.awt.Frame.MAXIMIZED_BOTH) ==
                    java.awt.Frame.MAXIMIZED_BOTH
            windowStateStore.save(
                WindowState(
                    placement = if (maximized) {
                        WindowPlacement.Maximized
                    } else {
                        WindowPlacement.Floating
                    },
                    position = WindowPosition(
                        (current.x / scale).dp,
                        (current.y / scale).dp,
                    ),
                    size = DpSize((current.width / scale).dp, (current.height / scale).dp),
                ),
            )
        }
    }

    /** 把主窗口唤回前台（托盘「显示」与通知点击共用） */
    private fun showWindow() {
        val window = frame ?: return
        window.isVisible = true
        // 先从最小化恢复，否则「显示」只是让任务栏多一个缩起来的窗口
        window.extendedState = java.awt.Frame.NORMAL
        window.toFront()
        window.requestFocus()
    }

    private fun onSelfTestResult(payload: String) {
        println("[LifeBoard] selftest 结果：$payload")
        runCatching { selfTestFile?.writeText(payload, Charsets.UTF_8) }
        // 只有 {ok:true} 才算桥真的通了；其余按失败退出，避免「跑完就算过」
        close(if (payload.contains("\"ok\":true")) 0 else 2)
    }

    /**
     * 单次关闭流程。
     *
     * 拆的顺序与创建相反：浏览器 → 消息路由 → 客户端 → CefApp → 业务 scope →
     * 依赖装配（关库、停定时器）。CefApp 必须在浏览器之后 dispose，
     * 否则会看到浏览器还在用已释放的原生句柄。
     *
     * 最后**同步** `exitProcess`，不能留延时：JCEF 的消息循环挂在 Swing Timer 上，
     * 一旦 CefApp 已 dispose 而 Timer 又跑了一次 `N_DoMessageLoopWork`，
     * libcef 会直接访问已释放的内存并让进程崩掉（本机实测过）。
     */
    private fun close(code: Int) {
        if (!closed.compareAndSet(false, true)) return
        selfTestTimer?.stop()

        runCatching { browser?.close(true) }
        runCatching { router?.dispose() }
        runCatching { client?.dispose() }
        runCatching { cefApp?.dispose() }
        // 端口先于业务 scope 关闭：监听线程里可能还有 runBlocking 的 fetch
        runCatching { bridge.proxy?.stop() }
        runCatching { assetServer?.stop() }
        runCatching { navTimer?.stop() }
        runCatching { scope.cancel() }
        // 先存几何再关库：窗口还在时读到的才是用户最终的状态
        runCatching { saveGeometry() }
        runCatching { tray?.uninstall() }
        runCatching { DesktopPlatformDependencies.shutdown() }
        runCatching { frame?.dispose() }

        exitProcess(code)
    }

    private companion object {
        const val SELFTEST_PREFIX = "[LifeBoard selftest]"
        const val SELFTEST_TIMEOUT_MS = 120_000

        /**
         * 自检脚本：走 `cefQuery` 调 `app.info`，把响应打到控制台。
         *
         * 不依赖前端 bundle 里的 `bridge` 封装——自检要验证的是壳这一层，
         * 前端代码有问题时应该单独定位，而不是混在一起看不出是谁的错。
         */
        val SELFTEST_SCRIPT: String = """
            (function () {
              cefQuery({
                request: JSON.stringify({ method: 'app.info' }),
                onSuccess: function (response) {
                  console.log('$SELFTEST_PREFIX' + response)
                },
                onFailure: function (code, message) {
                  console.log('$SELFTEST_PREFIX' + JSON.stringify({ ok: false, error: { code: String(code), message: String(message) } }))
                }
              })
            })()
        """.trimIndent()
    }
}
