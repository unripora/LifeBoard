package com.lifeboard.app.web

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import com.lifeboard.app.R

/**
 * 沉浸页右侧贴边控制条。
 *
 * 右边居中贴边竖着一条灰色短线（28×56dp 热区里 4×40dp 圆角竖条）：
 * 点击展开/收起；展开后刷新 → 最小化 → 关闭沿竖条左侧纵向排列。
 * 有鼠标的设备悬停在热区上直接展开，指针离开约 0.8s 后收起。
 */
class SurfaceWebControls(
    private val context: Context,
    private val dark: Boolean,
    private val onRefresh: () -> Unit,
    private val onMinimize: () -> Unit,
    private val onClose: () -> Unit,
) {
    private val hideHandler = Handler(Looper.getMainLooper())
    private var hideRunnable: Runnable? = null
    private lateinit var column: LinearLayout
    private lateinit var handle: FrameLayout

    /** 挂到沉浸页根布局上的控制层 */
    val view: FrameLayout = build()

    private fun build(): FrameLayout {
        val overlay = FrameLayout(context).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        column = LinearLayout(context).apply {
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
        column.addView(button(R.drawable.ic_surface_refresh, "刷新页面", onRefresh))
        column.addView(button(R.drawable.ic_surface_minimize, "最小化到应用", onMinimize))
        column.addView(button(R.drawable.ic_surface_close, "关闭沉浸页", onClose))
        column.setOnHoverListener { _, event ->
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

        handle = FrameLayout(context).apply {
            contentDescription = "显示沉浸页控制按钮"
            isClickable = true
            layoutParams = FrameLayout.LayoutParams(dp(28), dp(56)).apply {
                gravity = Gravity.END or Gravity.CENTER_VERTICAL
                rightMargin = 0
            }
            setOnClickListener { toggle() }
            setOnHoverListener { _, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_HOVER_ENTER -> {
                        cancelHide()
                        show()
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
        handle.addView(
            View(context).apply {
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dp(2).toFloat()
                    setColor(if (dark) 0x66FFFFFF else 0x66000000)
                }
                layoutParams = FrameLayout.LayoutParams(dp(4), dp(44)).apply {
                    gravity = Gravity.END or Gravity.CENTER_VERTICAL
                    // 留 2dp：完全贴死边缘会被 WebView 的滚动条压住看不见
                    rightMargin = dp(2)
                }
            },
        )
        overlay.addView(column)
        overlay.addView(handle)
        return overlay
    }

    private fun button(iconRes: Int, description: String, onClick: () -> Unit): ImageButton =
        ImageButton(context).apply {
            setImageResource(iconRes)
            contentDescription = description
            setBackground(
                GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(if (dark) 0x66000000 else 0x66FFFFFF)
                },
            )
            val pad = dp(9)
            setPadding(pad, pad, pad, pad)
            imageTintList = ColorStateList.valueOf(
                if (dark) Color.WHITE else Color.parseColor("#1A1A1A"),
            )
            val size = dp(40)
            layoutParams = LinearLayout.LayoutParams(size, size).apply { topMargin = dp(8) }
            setOnClickListener { onClick() }
        }

    fun show() {
        if (::column.isInitialized) column.visibility = View.VISIBLE
    }

    fun hide() {
        if (::column.isInitialized) column.visibility = View.GONE
    }

    private fun toggle() {
        if (column.visibility == View.VISIBLE) hide() else show()
    }

    private fun scheduleHide() {
        cancelHide()
        val runnable = Runnable { hide() }
        hideRunnable = runnable
        hideHandler.postDelayed(runnable, 800L)
    }

    private fun cancelHide() {
        hideRunnable?.let { hideHandler.removeCallbacks(it) }
        hideRunnable = null
    }

    /** 抓图前隐藏控制条，返回热区原本是否可见，抓完由 [endCapture] 还原 */
    fun beginCapture(): Boolean {
        hide()
        val wasVisible = ::handle.isInitialized && handle.visibility == View.VISIBLE
        if (wasVisible) handle.visibility = View.INVISIBLE
        return wasVisible
    }

    fun endCapture(handleWasVisible: Boolean) {
        if (handleWasVisible && ::handle.isInitialized) handle.visibility = View.VISIBLE
    }

    fun destroy() {
        cancelHide()
        hideHandler.removeCallbacksAndMessages(null)
    }

    private fun dp(value: Int): Int =
        (value * context.resources.displayMetrics.density).toInt()
}
