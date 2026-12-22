package com.lifeboard.shared.platform

/**
 * 已知设置键的类型契约（Kotlin / Rust 迁移与写入共用口径）。
 *
 * `app_setting.valueType` 的合法值：`string` / `int` / `long` / `bool`。
 * 当前宿主真实使用的非字符串键只有四类布尔开关；其余键默认 string。
 * Rust 侧同名列表见 `src-tauri/src/platform/migration.rs`，两端由对照测试锁定。
 */
object SettingsKeyTypes {
    const val STRING = "string"
    const val INT = "int"
    const val LONG = "long"
    const val BOOL = "bool"

    val BOOL_KEYS: Set<String> = setOf(
        "pluginNetworkHttpEnabled",
        "pluginNetworkSurfaceEnabled",
        "plugin.runtime.lazy",
        "plugin.runtime.evict",
    )

    fun typeOf(key: String): String = if (key in BOOL_KEYS) BOOL else STRING

    /** 把值按声明类型规范化；无法解析时退化为 string。 */
    fun normalize(key: String, value: String): Pair<String, String> {
        if (typeOf(key) == BOOL) {
            return when (value.trim().lowercase()) {
                "true", "1" -> "true" to BOOL
                "false", "0" -> "false" to BOOL
                else -> value to STRING
            }
        }
        return value to STRING
    }
}
