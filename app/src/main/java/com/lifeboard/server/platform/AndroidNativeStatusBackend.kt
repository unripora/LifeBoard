package com.lifeboard.server.platform

import android.content.Context
import com.lifeboard.server.notice.ScreenCaptureAccessibilityService
import com.lifeboard.server.notice.XposedHookStatus
import com.lifeboard.server.remind.RemindPermissions
import com.lifeboard.shared.platform.NativeStatusBackend
import com.lifeboard.shared.platform.NativeStatusItem
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * [NativeStatusBackend] 的 Android 实现（M9）。
 *
 * 只做转发与拼装，判断本身留在各自的权威位置：
 * 提醒/通知类五项来自 [RemindPermissions]（与 Compose 版提醒自检页同一份），
 * 无障碍来自 [ScreenCaptureAccessibilityService]，LSPosed 来自 hook 上报证据。
 * 复制一套判断会出现「设置页说已开、提醒页说没开」的分叉。
 */
class AndroidNativeStatusBackend(private val context: Context) : NativeStatusBackend {

    private val appContext = context.applicationContext

    override val available: Boolean = true

    override fun items(): List<NativeStatusItem> {
        val remindItems = runCatching { RemindPermissions.checkAll(appContext) }
            .getOrDefault(emptyList())
            .map { item ->
                NativeStatusItem(
                    key = item.key,
                    title = item.title,
                    description = item.description,
                    granted = item.granted,
                    required = item.required,
                )
            }
        return remindItems + accessibilityItem() + lsposedItem()
    }

    override fun openSettings(key: String): Boolean = when (key) {
        KEY_ACCESSIBILITY -> {
            ScreenCaptureAccessibilityService.openSettings(appContext)
            true
        }
        // LSPosed 状态只有一个证据，没有可跳转的系统页面
        KEY_LSPOSED -> false
        else -> RemindPermissions.open(appContext, key)
    }

    private fun accessibilityItem(): NativeStatusItem {
        val enabled = runCatching {
            ScreenCaptureAccessibilityService.isEnabled(appContext)
        }.getOrDefault(false)
        return NativeStatusItem(
            key = KEY_ACCESSIBILITY,
            title = "读屏采集（无障碍）",
            description = if (enabled) {
                "已授权，可读取屏幕内容"
            } else {
                "未授权：屏幕使用与打卡识别都会失效，需在系统无障碍里开启本应用"
            },
            granted = enabled,
            required = false,
            detail = null,
        )
    }

    /**
     * LSPosed 模块状态。
     *
     * 判定依据是「hook 是否真的跑过」（见 [XposedHookStatus]）。文案刻意写成
     * 「最近一次上报」而不是「已激活」：没有上报既可能是模块没启用，
     * 也可能是模块正常但最近没有通知，应用侧无法区分。
     */
    private fun lsposedItem(): NativeStatusItem {
        val lastReportAt = runCatching { XposedHookStatus.lastReportAt(appContext) }
            .getOrDefault(0L)
        val granted = lastReportAt > 0L
        return NativeStatusItem(
            key = KEY_LSPOSED,
            title = "LSPosed 模块",
            description = if (granted) {
                // 接收器 exported 且无权限（D.6），上报来源无法证实，只如实说「收到过」
                "曾收到过系统通知 hook 上报（来源未校验，仅供参考）"
            } else {
                "未检测到 hook 上报：模块未启用、未重启生效，或最近没有收到通知"
            },
            granted = granted,
            required = false,
            detail = if (granted) {
                "最近一次上报：" + FORMATTER.format(
                    Instant.ofEpochMilli(lastReportAt).atZone(ZoneId.systemDefault()),
                )
            } else {
                null
            },
        )
    }

    private companion object {
        const val KEY_ACCESSIBILITY = "accessibility"
        const val KEY_LSPOSED = "lsposed"

        val FORMATTER: DateTimeFormatter = DateTimeFormatter.ofPattern("MM-dd HH:mm")
    }
}
