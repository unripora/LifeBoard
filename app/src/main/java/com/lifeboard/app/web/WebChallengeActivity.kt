package com.lifeboard.app.web

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import com.lifeboard.app.platform.AppForegroundGate

/**
 * 内置 WebView 过盾界面（Cloudflare challenge）。
 *
 * ## 定位
 *
 * 插件 HTTP 桥命中挑战（403 + `cf-mitigated: challenge`）时，由
 * [WebChallengeLauncher] 拉起本界面，让用户在系统 WebView 里完成验证。
 * 这是**正式弹窗**，不带调试按钮。
 *
 * ## 结果契约
 *
 * | resultCode | 含义 | extra |
 * |---|---|---|
 * | RESULT_OK | 拿到 cf_clearance | [EXTRA_COOKIE] 完整 cookie、[EXTRA_USER_AGENT] 当前 UA |
 * | RESULT_CANCELED | 用户关闭 / 返回键 / 超时 | 无 |
 *
 * 除了 `setResult`，结束时还会主动回填给 [WebChallengeLauncher]：本界面是用
 * `FLAG_ACTIVITY_NEW_TASK` 从 Application Context 启动的，没有 Activity 结果通道，
 * 挂起结果的收口靠这条回调完成（`setResult` 只是保留标准契约，便于将来改用 launcher）。
 */
class WebChallengeActivity : Activity() {

    companion object {
        const val EXTRA_ORIGIN = "webchallenge.origin"
        const val EXTRA_REASON = "webchallenge.reason"
        const val EXTRA_COOKIE = "webchallenge.cookie"
        const val EXTRA_USER_AGENT = "webchallenge.userAgent"

        /** 拿到 clearance 后轮询间隔 */
        private const val POLL_INTERVAL_MS = 1_000L

        /** 最多轮询次数：约 60 秒 */
        private const val MAX_POLLS = 60

        /** 总超时：无论页面处于何种状态，90 秒后自动取消 */
        private const val TOTAL_TIMEOUT_MS = 90_000L
    }

    private lateinit var webView: WebView
    private lateinit var statusView: TextView

    private val handler = Handler(Looper.getMainLooper())
    private val timeoutRunnable = Runnable { finishCanceled() }

    private lateinit var origin: String
    private var reason: String? = null

    private var finished = false
    private var attempts = 0
    private var pollingStarted = false

    /** 用真实机型拼一个移动版 Chrome UA，降低被 Turnstile 判定为 WebView 的概率 */
    private val chromeMobileUa: String
        get() = "Mozilla/5.0 (Linux; Android ${Build.VERSION.RELEASE}; ${Build.MODEL}) " +
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"

    /** 底部固定提示；若调用方给了原因文案，先展示原因 */
    private val hintText: String
        get() = reason?.takeIf { it.isNotBlank() }
            ?.let { "$it\n完成安全验证后会自动关闭" }
            ?: "完成安全验证后会自动关闭"

    /** 每秒检查一次 cookie，命中 cf_clearance 即收口 */
    private val pollRunnable = object : Runnable {
        override fun run() {
            if (finished) return
            val cookie = CookieManager.getInstance().getCookie(origin).orEmpty()
            val hasClearance = cookie.split(';')
                .any { it.trim().startsWith("cf_clearance=", ignoreCase = true) }
            if (hasClearance) {
                finishOk(cookie)
                return
            }
            attempts += 1
            if (attempts >= MAX_POLLS) {
                finishCanceled()
                return
            }
            setStatus("正在等待验证通过…（$attempts/$MAX_POLLS）")
            handler.postDelayed(this, POLL_INTERVAL_MS)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        origin = intent.getStringExtra(EXTRA_ORIGIN).orEmpty().trim()
        reason = intent.getStringExtra(EXTRA_REASON)

        // origin 是过盾的必要输入，缺失就直接按取消收口，不展示空白页
        if (origin.isEmpty()) {
            finishCanceled()
            return
        }

        setContentView(buildContentView())
        setStatus("正在加载页面…")
        handler.postDelayed(timeoutRunnable, TOTAL_TIMEOUT_MS)
        webView.loadUrl(origin)
    }

    override fun onStart() {
        super.onStart()
        // 全局定时器可能被别的 Activity 的 onStop 暂停过；回到前台先恢复，
        // 否则 Cloudflare 验证页的脚本会停住
        if (::webView.isInitialized) webView.resumeTimers()
    }

    override fun onStop() {
        // 与主界面同一口径：整个应用都没有可见 Activity 时才暂停全局定时器
        if (::webView.isInitialized && AppForegroundGate.startedCount() <= 1) {
            webView.pauseTimers()
        }
        super.onStop()
    }

    /** 代码构建界面：顶部标题栏（标题 + 关闭），中间 WebView，底部状态文本 */
    private fun buildContentView(): LinearLayout {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
        }

        val titleBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), dp(12), dp(8), dp(12))
        }
        titleBar.addView(
            TextView(this).apply {
                text = "安全验证"
                textSize = 17f
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            },
        )
        titleBar.addView(
            Button(this).apply {
                text = "关闭"
                setOnClickListener { finishCanceled() }
            },
        )
        root.addView(titleBar)

        webView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
            with(settings) {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                cacheMode = WebSettings.LOAD_DEFAULT
                userAgentString = chromeMobileUa
            }
            webChromeClient = WebChromeClient()
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    if (finished) return
                    setStatus("页面已加载，等待安全验证…")
                    startPolling()
                }
            }
        }
        // 第三方 cookie 必须开启：challenge 的 set-cookie 出现在跨站响应里
        val cookies = CookieManager.getInstance()
        cookies.setAcceptCookie(true)
        cookies.setAcceptThirdPartyCookies(webView, true)
        root.addView(webView)

        statusView = TextView(this).apply {
            text = hintText
            textSize = 13f
            setPadding(dp(16), dp(10), dp(16), dp(16))
        }
        root.addView(statusView)

        return root
    }

    /** 只启动一次轮询；页内重定向会重复触发 onPageFinished，不必重新计时 */
    private fun startPolling() {
        if (pollingStarted) return
        pollingStarted = true
        handler.post(pollRunnable)
    }

    private fun setStatus(text: String) {
        statusView.text = "$hintText\n$text"
    }

    private fun finishOk(cookie: String) {
        if (finished) return
        finished = true
        handler.removeCallbacksAndMessages(null)
        val userAgent = webView.settings.userAgentString ?: chromeMobileUa
        WebChallengeLauncher.deliver(cookie, userAgent)
        setResult(
            RESULT_OK,
            Intent()
                .putExtra(EXTRA_COOKIE, cookie)
                .putExtra(EXTRA_USER_AGENT, userAgent),
        )
        finish()
    }

    private fun finishCanceled() {
        if (finished) return
        finished = true
        handler.removeCallbacksAndMessages(null)
        WebChallengeLauncher.cancelCurrent()
        setResult(RESULT_CANCELED)
        finish()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    override fun onBackPressed() {
        finishCanceled()
    }

    override fun onDestroy() {
        finished = true
        handler.removeCallbacksAndMessages(null)
        if (::webView.isInitialized) {
            webView.destroy()
        }
        super.onDestroy()
    }
}
