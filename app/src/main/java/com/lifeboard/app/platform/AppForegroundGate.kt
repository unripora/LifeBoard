package com.lifeboard.app.platform

import android.app.Activity
import android.app.Application
import android.os.Bundle

/**
 * 应用级 Activity 计数，用于判断「整个应用是否还有可见界面」。
 *
 * 为什么需要这一层：`WebView.pauseTimers()` 是**进程级**的，会暂停进程内所有
 * WebView 的 JS 定时器。主界面被沉浸页、过盾页盖住时同样会走 `onStop`；
 * 如果只按单个 Activity 的 `onStop` 调用 `pauseTimers()`，被盖在上层的 WebView
 * 会一起被冻住——站点启动脚本（依赖定时器/任务队列）永远执行不完，表现为
 * 一直停在启动页。只有整个应用都没有 started 的 Activity 时才应该暂停。
 *
 * 注意回调顺序：`Activity.onStop()` 返回后框架才回调 [onActivityStopped]，
 * 所以 Activity 在自己的 `onStop` 里判断时，当前 Activity 仍被计数在内，
 * 应使用「计数 <= 1 表示只剩自己」。
 */
object AppForegroundGate : Application.ActivityLifecycleCallbacks {

    private var started = 0

    /** 当前处于 started 状态的 Activity 数（含正在走 onStop 的那个） */
    fun startedCount(): Int = started

    override fun onActivityStarted(activity: Activity) {
        started += 1
    }

    override fun onActivityStopped(activity: Activity) {
        if (started > 0) started -= 1
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit

    override fun onActivityResumed(activity: Activity) = Unit

    override fun onActivityPaused(activity: Activity) = Unit

    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit

    override fun onActivityDestroyed(activity: Activity) = Unit
}
