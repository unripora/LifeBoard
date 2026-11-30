package com.lifeboard.shared.platform

/**
 * 界面壳（Web / Compose）的启动偏好（M10）。
 *
 * ## 为什么是持久化偏好而不是编译期开关
 *
 * 整端切换要求「回滚不用重装」：用户在 Web 壳里遇到问题，改成 Compose 后
 * 下一次启动就该生效。所以值存在 [SettingsStore]（键 `ui_shell`），
 * 两端读同一个键，语义一致——**启动时决定，不做运行时热切**。
 *
 * 默认 [WEB]：M10 之后新装用户直接进入 Web 壳；Compose 壳保留一个版本
 * 作为回滚路径，等验收稳定后再删除。
 */
object UiShellPreference {

    /** 键名；Web 前端通过 `settings.get/set` 直接读写同一个键 */
    const val KEY = "ui_shell"

    const val WEB = "web"
    const val COMPOSE = "compose"

    const val DEFAULT = WEB

    /** 读当前偏好；脏值（如降级残留）一律回退默认 */
    fun read(settings: SettingsStore): String {
        val value = settings.getString(KEY, DEFAULT)
        return if (value == COMPOSE) COMPOSE else WEB
    }

    fun write(settings: SettingsStore, value: String) {
        settings.putString(KEY, if (value == COMPOSE) COMPOSE else WEB)
    }
}
