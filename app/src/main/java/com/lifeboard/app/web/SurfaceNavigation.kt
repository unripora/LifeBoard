package com.lifeboard.app.web

import kotlinx.coroutines.Job

/** 记录最后一次请求的完整入口。站内自行跳转不会改变这个入口。 */
internal data class SurfaceTarget(val pluginId: String, val instanceId: String, val url: String)

/** Activity 复用时取消旧的异步准备工作，避免旧导航晚到覆盖新页面。仅在主线程使用。 */
internal class SurfaceNavigation {
    private var target: SurfaceTarget? = null
    private var pending: Job? = null

    fun navigate(next: SurfaceTarget, start: () -> Job?) {
        if (next == target) return
        pending?.cancel()
        target = next
        pending = start()
    }
}
