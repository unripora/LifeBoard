package com.lifeboard.app

import android.annotation.SuppressLint
import android.graphics.Color
import android.util.Log
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.Button
import androidx.activity.addCallback
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat.Type
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.webkit.WebViewAssetLoader
import kotlin.math.abs
import kotlin.math.roundToInt

private const val LOCAL = "https://appassets.androidplatform.net/m0/viewport.html"
private const val HTTP = "http://127.0.0.1:17863/"
private const val SITE = "https://linux.do/"
private const val TAG = "ViewportM0"

internal data class ProbeVisibility(val panelVisible: Boolean, val recallVisible: Boolean) {
    val isVisible: Boolean get() = panelVisible || recallVisible
}

/** 对话框期间让出页面与控制条，关闭后按最新固定状态恢复。 */
internal class WindowFocusYieldState {
    private var previous: ProbeVisibility? = null

    fun onFocusLost(current: ProbeVisibility): ProbeVisibility? {
        if (previous == null && current.isVisible) previous = current
        return if (previous == null) null else ProbeVisibility(panelVisible = false, recallVisible = false)
    }

    fun onFocusGained(pinned: Boolean): ProbeVisibility? {
        val old = previous ?: return null
        previous = null
        return if (pinned && old.panelVisible) {
            // 固定窗在模态窗口关闭后不直接盖回页面，只保留原位唤回入口。
            ProbeVisibility(panelVisible = false, recallVisible = true)
        } else {
            old
        }
    }
}

/** 忽略鼠标松开后的同位置悬停；只有随后真实移动才允许唤回隐藏窗。 */
internal class PostDragHoverGate(private val minimumMovementPx: Float = 2f) {
    private var waitingForMove = false
    private var releaseX = 0f
    private var releaseY = 0f

    fun onMouseReleased(x: Float, y: Float) {
        releaseX = x
        releaseY = y
        waitingForMove = true
    }

    fun shouldIgnoreHover(x: Float, y: Float): Boolean {
        if (!waitingForMove) return false
        if (abs(x - releaseX) <= minimumMovementPx && abs(y - releaseY) <= minimumMovementPx) {
            return true
        }
        waitingForMove = false
        return false
    }
}

internal fun WebShellActivity.viewportContainer(): FrameLayout {
    // 主 Activity 可被外部启动，禁止把任意 Intent 字符串当作网址。
    val source = when (intent.getStringExtra("viewportM0")) {
        "local" -> LOCAL
        "http" -> HTTP
        "site" -> SITE
        else -> return FrameLayout(this)
    }
    return ProbeContainer(this, source)
}

internal fun WebShellActivity.attachViewportProbe(container: FrameLayout) {
    if (container is ProbeContainer) ViewportProbe(this, container).open(container.source)
}

private class ProbeContainer(host: WebShellActivity, val source: String) : FrameLayout(host) {
    var probe: ViewportProbe? = null
    private var swallowing = false

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) swallowing = probe?.outsideTap(event) == true
        if (event.pointerCount > 0 && event.getToolType(0) == MotionEvent.TOOL_TYPE_MOUSE) {
            val released = event.actionMasked == MotionEvent.ACTION_UP ||
                event.actionMasked == MotionEvent.ACTION_BUTTON_RELEASE && event.buttonState == 0
            if (released && event.buttonState == 0) probe?.mouseReleased(event.x, event.y)
        }
        val consume = swallowing
        val handled = if (consume) true else super.dispatchTouchEvent(event)
        if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
            swallowing = false
        }
        return handled
    }

    override fun dispatchHoverEvent(event: MotionEvent): Boolean {
        probe?.hover(event)
        return super.dispatchHoverEvent(event)
    }

    override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
        super.onWindowFocusChanged(hasWindowFocus)
        probe?.windowFocusChanged(hasWindowFocus)
    }
}

/** 只验证同窗布局和输入。不注册主界面或插件桥，不接入取数会话。 */
private class ViewportProbe(
    private val host: WebShellActivity,
    private val root: ProbeContainer,
) : DefaultLifecycleObserver {
    private val panel = LinearLayout(host).apply {
        orientation = LinearLayout.HORIZONTAL
        setBackgroundColor(Color.WHITE)
        elevation = dp(8).toFloat()
    }
    private val page = WebView(host)
    private var safe = Insets.NONE
    private var compact = false
    private var pinned = false
    private var ime = false
    private val focusYield = WindowFocusYieldState()
    private val postDragHoverGate = PostDragHoverGate()
    private val recall = Button(host).apply {
        text = "│"
        contentDescription = "唤回固定小窗"
        visibility = View.GONE
        setOnClickListener { reveal() }
    }
    private val hide = Runnable {
        pending = false
        if (root.hasWindowFocus() && !ime && host.lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) conceal()
    }
    private var pending = false

    private fun cancelHide() {
        pending = false
        root.removeCallbacks(hide)
    }

    private fun contains(event: MotionEvent) = event.x >= panel.left && event.x < panel.right &&
        event.y >= panel.top && event.y < panel.bottom

    fun outsideTap(event: MotionEvent): Boolean {
        cancelHide()
        if (!pinned || !panel.isShown || contains(event) || event.getToolType(0) != MotionEvent.TOOL_TYPE_FINGER) return false
        conceal()
        return true
    }

    fun hover(event: MotionEvent) {
        if (!pinned || !root.hasWindowFocus() || event.buttonState != 0) return
        if (postDragHoverGate.shouldIgnoreHover(event.x, event.y)) return
        if (event.actionMasked != MotionEvent.ACTION_HOVER_EXIT && contains(event)) {
            cancelHide()
            if (!panel.isShown && event.actionMasked == MotionEvent.ACTION_HOVER_MOVE) reveal()
        } else if (!pending && panel.isShown) {
            pending = true
            root.postDelayed(hide, 300)
        }
    }

    fun mouseReleased(x: Float, y: Float) {
        postDragHoverGate.onMouseReleased(x, y)
    }

    fun windowFocusChanged(hasWindowFocus: Boolean) {
        if (!hasWindowFocus) {
            cancelHide()
            val hidden = focusYield.onFocusLost(
                ProbeVisibility(
                    panelVisible = panel.visibility == View.VISIBLE,
                    recallVisible = recall.visibility == View.VISIBLE,
                ),
            ) ?: return
            applyVisibility(hidden)
            Log.d(TAG, "窗口失焦，原型让位")
            return
        }

        val restored = focusYield.onFocusGained(pinned) ?: return
        applyVisibility(restored)
        Log.d(TAG, "窗口恢复焦点，页面显隐已重新判定")
    }

    private fun applyVisibility(visibility: ProbeVisibility) {
        panel.visibility = if (visibility.panelVisible) View.VISIBLE else View.INVISIBLE
        recall.visibility = if (visibility.recallVisible) View.VISIBLE else View.GONE
        back.isEnabled = visibility.panelVisible
    }

    private fun conceal() {
        cancelHide()
        if (!pinned) return
        if (panel.hasFocus()) root.getChildAt(0).requestFocus()
        panel.visibility = View.INVISIBLE
        recall.visibility = View.VISIBLE
        back.isEnabled = false
        Log.d(TAG, "隐藏，页面焦点=${page.hasFocus()}，加载完成回调=$loads")
    }

    private fun reveal() {
        cancelHide()
        recall.visibility = View.GONE
        panel.visibility = View.VISIBLE
        back.isEnabled = true
        Log.d(TAG, "唤回，视图=${page.hashCode()}，加载完成回调=$loads")
    }
    private var loads = 0
    private val resize = View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> layout() }
    private val back = host.onBackPressedDispatcher.addCallback(host) {
        if (page.canGoBack()) page.goBack() else close()
    }

    @SuppressLint("SetJavaScriptEnabled")
    fun open(source: String) {
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/m0/", WebViewAssetLoader.AssetsPathHandler(host)).build()
        page.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
        }
        page.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                if (source == LOCAL && request.url.toString().substringBefore('#') == LOCAL) {
                    loader.shouldInterceptRequest(request.url)
                } else null

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val next = request.url.toString().substringBefore('#')
                return if (source == SITE) !next.startsWith(SITE) else next != source
            }

            override fun onPageFinished(view: WebView, url: String) {
                Log.d(TAG, "加载完成回调=${++loads}，视图=${view.hashCode()}")
            }
        }
        page.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            Log.d(TAG, "页面像素=${page.width}×${page.height}，视图=${page.hashCode()}，同窗=${page.windowToken == root.windowToken}")
        }
        panel.addView(page, LinearLayout.LayoutParams(0, MATCH_PARENT, 1f))
        // 调试条独占右侧一列，不覆盖页面滚动条，也不在主界面铺设拦截层。
        val bar = LinearLayout(host).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(0xffe6eef2.toInt())
        }
        fun button(icon: Int, label: String, action: (View) -> Unit) {
            bar.addView(ImageButton(host).apply {
                setImageResource(icon)
                setColorFilter(0xff124859.toInt())
                contentDescription = label
                setOnClickListener(action)
            }, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        }
        button(R.drawable.ic_surface_refresh, "刷新页面") { page.reload() }
        val pin = Button(host).apply {
            setPadding(0, 0, 0, 0)
            text = "固定"
            visibility = View.GONE
            setOnClickListener {
                cancelHide()
                pinned = !pinned
                text = if (pinned) "解锁" else "固定"
            }
        }
        button(R.drawable.ic_surface_minimize, "切换小窗") {
            compact = !compact
            cancelHide()
            pinned = false
            pin.text = "固定"
            pin.visibility = if (compact) View.VISIBLE else View.GONE
            it.contentDescription = if (compact) "还原大窗" else "切换小窗"
            it.rotation = if (compact) 180f else 0f
            layout()
        }
        bar.addView(pin, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        button(R.drawable.ic_surface_close, "关闭测试页") { close() }
        panel.addView(bar, LinearLayout.LayoutParams(dp(44), MATCH_PARENT))
        ViewCompat.setOnApplyWindowInsetsListener(panel) { _, insets ->
            safe = insets.getInsets(Type.systemBars() or Type.displayCutout() or Type.ime())
            ime = insets.isVisible(Type.ime())
            layout()
            insets
        }
        root.addOnLayoutChangeListener(resize)
        root.probe = this
        root.addView(recall, FrameLayout.LayoutParams(dp(40), dp(56), Gravity.RIGHT or Gravity.TOP))
        root.addView(panel, FrameLayout.LayoutParams(1, 1))
        host.lifecycle.addObserver(this)
        page.loadUrl(source)
    }

    private fun layout() {
        val width = (root.width - safe.left - safe.right).coerceAtLeast(1)
        val height = (root.height - safe.top - safe.bottom).coerceAtLeast(1)
        val w = if (compact) (width * 0.78f).roundToInt() else width
        val h = if (compact) (height * 0.56f).roundToInt() else height
        val left = safe.left + width - w
        val handle = recall.layoutParams as FrameLayout.LayoutParams
        val handleTop = safe.top + ((h - handle.height) / 2).coerceAtLeast(0)
        if (handle.topMargin != handleTop || handle.rightMargin != safe.right) {
            handle.topMargin = handleTop
            handle.rightMargin = safe.right
            recall.layoutParams = handle
        }
        val params = panel.layoutParams as FrameLayout.LayoutParams
        if (params.width == w && params.height == h && params.leftMargin == left && params.topMargin == safe.top) return
        params.width = w
        params.height = h
        params.leftMargin = left
        params.topMargin = safe.top
        params.gravity = Gravity.TOP or Gravity.LEFT
        panel.layoutParams = params
    }

    private fun dp(value: Int) = (value * host.resources.displayMetrics.density).roundToInt()

    override fun onPause(owner: LifecycleOwner) {
        cancelHide()
        page.onPause()
    }
    override fun onResume(owner: LifecycleOwner) = page.onResume()
    override fun onDestroy(owner: LifecycleOwner) = close()

    private fun close() {
        cancelHide()
        root.probe = null
        root.removeView(recall)
        host.lifecycle.removeObserver(this)
        back.remove()
        root.removeOnLayoutChangeListener(resize)
        root.removeView(panel)
        panel.removeView(page)
        page.stopLoading()
        page.destroy()
    }
}
