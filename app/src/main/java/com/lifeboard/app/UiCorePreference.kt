package com.lifeboard.app

import com.lifeboard.shared.platform.SettingsStore

/**
 * `ui_core` 偏好：Android 业务核心跑 Rust 还是 Kotlin。
 *
 * 2026-12-01 起默认 Rust；保留显式 `ui_core=kotlin` 作为回滚开关。
 * 未知值按默认处理（Rust），避免脏数据把用户锁死在旧实现上。
 * 注意：核心在进程启动时装配，切换后必须重启进程才生效。
 */
object UiCorePreference {

    const val KEY = "ui_core"
    const val RUST = "rust"
    const val KOTLIN = "kotlin"

    fun read(settings: SettingsStore): String {
        val raw = settings.getString(KEY).trim()
        return if (raw.equals(KOTLIN, ignoreCase = true)) KOTLIN else RUST
    }

    fun isRust(settings: SettingsStore): Boolean = read(settings) == RUST
}
