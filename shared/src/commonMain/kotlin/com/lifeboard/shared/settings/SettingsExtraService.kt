package com.lifeboard.shared.settings

import com.lifeboard.shared.platform.AppIconProvider
import com.lifeboard.shared.platform.CaptureBackend
import com.lifeboard.shared.platform.CollectionBackend
import com.lifeboard.shared.platform.RefreshInterval
import kotlinx.serialization.Serializable
import kotlin.io.encoding.Base64

/**
 * 设置页三个子页里与业务有关的两块（M5d）：采集与关于。
 *
 * 外观（明暗 / 色系）已由 `AppearanceState` 与 `settings.get/set` 覆盖，这里只补：
 * - 自动刷新周期：写入必须与「按新周期重排」合成一个动作，所以走 [CollectionBackend]
 * - 灭屏暂停读屏：只有平台自报 `available` 时才存在这个开关
 * - 应用图标：关于页的抬头，取不到就让前端退首字母占位
 *
 * ## 未装配一律降级，不抛异常
 *
 * 纯测试环境与浏览器 mock 没有平台能力，抛异常只会让整页报错。
 * 采集降级成「不支持」、图标返回 null，前端按 Compose 的口径显示说明或占位。
 */
class SettingsExtraService(
    private val collection: CollectionBackend? = null,
    private val capture: CaptureBackend? = null,
    private val appIcon: AppIconProvider? = null,
) {

    /** 对应桥方法 `settings.collection` */
    fun collectionSettings(): CollectionSettingsDto {
        val backend = collection
        val supported = backend?.supportsAutoRefresh == true
        return CollectionSettingsDto(
            interval = (backend?.currentInterval() ?: RefreshInterval.OFF).name,
            supportsAutoRefresh = supported,
            // 选项标签由枚举自带，前端不再维护一份中英文对照
            options = if (supported) {
                RefreshInterval.entries.map { RefreshOptionDto(it.name, it.label) }
            } else {
                emptyList()
            },
        )
    }

    /**
     * 对应桥方法 `settings.collection.set`。
     *
     * 未知枚举名与「平台不支持」都返回 false，而不是静默回退默认值：
     * 前者说明前端传错，后者说明这个按钮本不该被画出来。
     */
    suspend fun setCollectionInterval(interval: String): Boolean {
        val backend = collection ?: return false
        if (!backend.supportsAutoRefresh) return false
        val option = RefreshInterval.entries.firstOrNull { it.name == interval } ?: return false
        backend.setInterval(option)
        return true
    }

    /** 对应桥方法 `settings.capture` */
    fun captureSettings(): CaptureSettingsDto {
        val backend = capture
        val available = backend?.available == true
        return CaptureSettingsDto(
            available = available,
            // 不可用时给「暂停」的默认值，与 CaptureBackend.Unavailable 一致
            pauseOnScreenOff = if (available) backend!!.isPauseOnScreenOff() else true,
        )
    }

    /** 对应桥方法 `settings.capture.set`。没有读屏能力的宿主直接拒绝 */
    suspend fun setPauseOnScreenOff(value: Boolean): Boolean {
        val backend = capture ?: return false
        if (!backend.available) return false
        backend.setPauseOnScreenOff(value)
        return true
    }

    /** 对应桥方法 `app.icon`。取不到图标返回 null，由前端退首字母占位 */
    suspend fun appIconDataUri(): String? {
        val png = appIcon?.appIconPng() ?: return null
        if (png.isEmpty()) return null
        return "data:image/png;base64," + Base64.Default.encode(png)
    }
}

/** `settings.collection` 的返回结构 */
@Serializable
data class CollectionSettingsDto(
    /** `RefreshInterval` 枚举名 */
    val interval: String,
    val supportsAutoRefresh: Boolean,
    /** 可选项；平台不支持时为空 */
    val options: List<RefreshOptionDto>,
)

/** 一个刷新周期选项 */
@Serializable
data class RefreshOptionDto(
    val name: String,
    val label: String,
)

/** `settings.capture` 的返回结构 */
@Serializable
data class CaptureSettingsDto(
    val available: Boolean,
    val pauseOnScreenOff: Boolean,
)
