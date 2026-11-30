package com.lifeboard.desktop.platform

import com.lifeboard.shared.platform.SettingsStore
import java.util.prefs.Preferences

/**
 * [SettingsStore] 的桌面实现，落在 `java.util.prefs`。
 *
 * 选 `Preferences` 而不是自己写 properties 文件：它自带「按用户 + 按包名隔离」
 * 的路径规则，Windows 上落在注册表 `HKCU\Software\JavaSoft\Prefs`。
 *
 * 注意它**没有 `apply()`**：`put*` 之后由 JVM 异步刷盘，与 Android
 * `SharedPreferences.apply()` 的语义一致，所以契约里刻意没有暴露 flush。
 */
internal class PrefsSettingsStore : SettingsStore {

    private val prefs: Preferences = Preferences.userRoot().node("com/lifeboard/desktop")

    override fun getString(key: String, default: String): String = prefs.get(key, default)

    override fun getInt(key: String, default: Int): Int = prefs.getInt(key, default)

    override fun getLong(key: String, default: Long): Long = prefs.getLong(key, default)

    override fun getBoolean(key: String, default: Boolean): Boolean = prefs.getBoolean(key, default)

    // Preferences 不接受 null 值，这里用空串表示「清空」而不是 remove，
    // 与 Android 侧 putString(key, "") 的行为对齐
    override fun putString(key: String, value: String) = prefs.put(key, value)

    override fun putInt(key: String, value: Int) = prefs.putInt(key, value)

    override fun putLong(key: String, value: Long) = prefs.putLong(key, value)

    override fun putBoolean(key: String, value: Boolean) = prefs.putBoolean(key, value)

    override fun remove(key: String) = prefs.remove(key)

    override fun contains(key: String): Boolean = prefs.get(key, null) != null
}
