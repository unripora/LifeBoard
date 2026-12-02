package com.lifeboard.app.platform

import android.content.Context
import androidx.core.app.NotificationManagerCompat
import com.lifeboard.server.notice.NoticeListenerService
import com.lifeboard.server.notice.ScreenCaptureAccessibilityService
import com.lifeboard.server.notice.XposedHookStatus
import com.lifeboard.server.remind.RemindScheduler
import com.lifeboard.server.source.ScreenTimeDataSource
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * Android 壳的能力快照（D10）。
 *
 * 一份 `web/dist` 跑在能力差异很大的多个壳里，前端按这份快照决定入口显隐，
 * 不按平台名猜功能。这里只如实描述 Android 侧事实，判断一律复用各能力的
 * 权威出处（通知使用权、无障碍、UsageStats、LSPosed 上报证据），
 * 不另写一套判定，避免出现「设置页说已开、能力快照说没开」的分叉。
 *
 * 快照**不是授权**：桥与核心仍逐次校验，声明 `available` 只代表界面可以显示入口。
 */
object AndroidCapabilities {

    const val PROTOCOL = 1
    const val PLATFORM = "android"
    const val SHELL_VERSION = "webview-android/1"

    /** 所有当前能力都从协议 1 开始声明；删除能力才升级 protocol */
    private const val SINCE = 1

    fun snapshotJson(context: Context, coreVersion: String): String {
        val appContext = context.applicationContext
        val noticeListen = runCatching { NoticeListenerService.isEnabled(appContext) }
            .getOrDefault(false)
        val noticeSend = runCatching {
            NotificationManagerCompat.from(appContext).areNotificationsEnabled()
        }.getOrDefault(false)
        val accessibility = runCatching {
            ScreenCaptureAccessibilityService.isEnabled(appContext)
        }.getOrDefault(false)
        val screenTime = runCatching { ScreenTimeDataSource(appContext).hasPermission() }
            .getOrDefault(false)
        val exactAlarm = runCatching { RemindScheduler.canScheduleExact(appContext) }
            .getOrDefault(false)
        val lsposed = runCatching { XposedHookStatus.lastReportAt(appContext) > 0L }
            .getOrDefault(false)

        return buildJsonObject {
            put("protocol", PROTOCOL)
            put("platform", PLATFORM)
            put("coreVersion", coreVersion)
            put("shellVersion", SHELL_VERSION)
            putJsonObject("capabilities") {
                putJsonObject("notice.listen") {
                    entry(
                        if (noticeListen) STATE_AVAILABLE else STATE_PERMISSION_REQUIRED,
                        "notification_listener",
                    )
                }
                putJsonObject("notice.send") {
                    entry(
                        if (noticeSend) STATE_AVAILABLE else STATE_PERMISSION_REQUIRED,
                        "notification",
                    )
                }
                putJsonObject("automation.accessibility") {
                    entry(
                        if (accessibility) STATE_AVAILABLE else STATE_PERMISSION_REQUIRED,
                        "accessibility",
                    )
                }
                putJsonObject("screenTime") {
                    entry(
                        if (screenTime) STATE_AVAILABLE else STATE_PERMISSION_REQUIRED,
                        "usage_access",
                    )
                }
                // Android 没有托盘；入口由 Web 按此隐藏
                putJsonObject("tray") { entry(STATE_UNAVAILABLE) }
                // 精确闹钟未授予时仍能调度，只是 Doze 下可能延后 —— 属于降级而非不可用
                putJsonObject("scheduler") {
                    if (exactAlarm) entry(STATE_AVAILABLE) else entry(STATE_DEGRADED, "exact_alarm")
                }
                putJsonObject("secret.keystore") { entry(STATE_AVAILABLE) }
                putJsonObject("lsposed") {
                    entry(if (lsposed) STATE_AVAILABLE else STATE_UNAVAILABLE)
                }
                // 扫码（QCBookLog M1）：相机权限在拉起扫码页时申请，
                // 这里只声明「平台有入口」；真被拒会在 barcode.scan 调用时返回错误码
                putJsonObject("barcode.scan") {
                    entry(STATE_AVAILABLE, "camera")
                }
            }
        }.toString()
    }

    /**
     * 能力项只由状态、起始版本与可选提示组成。
     *
     * 字段与 D10 定稿一致；新增可选字段前先升协议，避免旧壳被新字段误导。
     */
    private fun JsonObjectBuilder.entry(state: String, hint: String? = null) {
        put("state", state)
        put("since", SINCE)
        if (hint != null) put("hint", hint)
    }

    private const val STATE_AVAILABLE = "available"
    private const val STATE_PERMISSION_REQUIRED = "permission_required"
    private const val STATE_DEGRADED = "degraded"
    private const val STATE_UNAVAILABLE = "unavailable"
}
