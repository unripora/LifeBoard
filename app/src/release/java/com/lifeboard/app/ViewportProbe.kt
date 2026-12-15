package com.lifeboard.app

import android.widget.FrameLayout

// 发布包不包含调试页面、启动参数解析或额外的 WebView。
internal fun WebShellActivity.viewportContainer() = FrameLayout(this)
internal fun WebShellActivity.attachViewportProbe(container: FrameLayout) = Unit
