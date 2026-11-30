package com.lifeboard.server.notice

import android.content.Context

/**
 * LSPosed 模块的「hook 上报证据」（M9）。
 *
 * ## 为什么只能存证据，不能直接探测
 *
 * 模块作用域只有 `system`（system_server），本应用进程里既没有注入
 * `XposedBridge`，也没有任何框架 API 可查「模块是否启用」。唯一可靠的
 * 事实是：模块的 hook 真的跑过——它每拦到一条通知就会广播到
 * [SystemNoticeReceiver]。所以这里把「最近一次上报时间」当作激活证据，
 * 状态页照实展示时间，而不是给出一个无法验证的「已激活」。
 *
 * ## 写入节流
 *
 * 通知是高频事件，每条都写一次 `SharedPreferences` 纯属浪费。
 * 一分钟一次足够表达「最近还活着」，也用不上更细的精度。
 */
object XposedHookStatus {

    private const val FILE = "lifeboard_hook"
    private const val KEY_LAST_REPORT_AT = "last_report_at"

    /** 两次落盘的最小间隔：同一分钟内的连续通知只记第一次 */
    private const val MIN_WRITE_INTERVAL_MS = 60_000L

    @Volatile
    private var lastWriteAt = 0L

    /** 记录一次 hook 上报（由 [SystemNoticeReceiver] 调用） */
    fun recordReport(context: Context, now: Long = System.currentTimeMillis()) {
        if (now - lastWriteAt < MIN_WRITE_INTERVAL_MS) return
        lastWriteAt = now
        prefs(context).edit().putLong(KEY_LAST_REPORT_AT, now).apply()
    }

    /** 最近一次上报时间；从未上报返回 0 */
    fun lastReportAt(context: Context): Long =
        prefs(context).getLong(KEY_LAST_REPORT_AT, 0L)

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
}
