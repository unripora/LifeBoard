package com.lifeboard.shared.service

import com.lifeboard.shared.platform.AppInfo
import com.lifeboard.shared.platform.NativeStatusBackend
import com.lifeboard.shared.platform.NativeStatusDto
import com.lifeboard.shared.platform.SettingsStore
import com.lifeboard.shared.platform.SourceHealthProbe

/**
 * 应用信息与设置读写（从 `ApplicationServices` 拆出，M-pre 技术债偿还）。
 *
 * 覆盖桥协议里的 `app.info` / `settings.*` 与「跳系统设置」两条通路；
 * 原生能力自检与数据源授权跳转也在这里，因为二者本质都是「把用户送到设置页」。
 *
 * @param settings 键值配置
 * @param info 只读运行环境信息
 * @param nativeStatusBackend 系统级能力自检；未装配时状态页返回「当前平台没有」
 * @param sourceHealth 数据源健康度探测；未装配时「去授权」返回 false
 */
class SettingsService(
    private val settings: SettingsStore,
    private val info: AppInfo,
    private val nativeStatusBackend: NativeStatusBackend?,
    private val sourceHealth: SourceHealthProbe?,
) {

    /** 对应桥方法 `app.info` */
    fun appInfo(): AppInfoDto = AppInfoDto(
        packageId = info.packageId,
        versionName = info.versionName,
        appLabel = info.appLabel,
        buildNumber = info.buildNumber,
        osDescription = info.osDescription,
        deviceDescription = info.deviceDescription,
        minPlatform = info.minPlatform,
        targetPlatform = info.targetPlatform,
        updatedAt = info.updatedAt,
    )

    /**
     * 对应桥方法 `settings.get`。
     *
     * 用字符串承载：外观设置（`theme_mode` / `color_palette`）本来就是枚举名。
     * 未设置过的键返回 null，让前端能区分「没设过」与「设过空串」。
     */
    fun getSetting(key: String): String? =
        if (settings.contains(key)) settings.getString(key, "") else null

    /**
     * 对应桥方法 `settings.set`。
     *
     * 只写字符串。调用方只应写自己拥有的键，不要用它覆盖平台侧的整型配置。
     */
    fun setSetting(key: String, value: String) {
        settings.putString(key, value)
    }

    /**
     * 对应桥方法 `app.native.status`。
     *
     * 未装配时返回 `available=false`，让界面显示「当前平台没有这些能力」，
     * 而不是把五项全部标成「未开启」——后者会让用户白找一圈设置。
     */
    fun nativeStatus(): NativeStatusDto {
        val backend = nativeStatusBackend
        if (backend == null || !backend.available) {
            return NativeStatusDto(available = false, items = emptyList())
        }
        return NativeStatusDto(available = true, items = backend.items())
    }

    /** 对应桥方法 `app.native.open`；未装配或不认识该键返回 false */
    fun openNativeSetting(key: String): Boolean =
        nativeStatusBackend?.takeIf { it.available }?.openSettings(key) ?: false

    /**
     * 对应桥方法 `panel.sourceHealth.open`。
     *
     * 面板「数据源状态」卡上的「去授权」：`actionKey` 由探测器自己发出，
     * 这里只负责原样转交，不解释含义（与 `SourceHealthProbe` 契约一致）。
     */
    fun openSourceHealthSettings(actionKey: String): Boolean =
        sourceHealth?.openSettings(actionKey) ?: false
}
