package com.lifeboard.shared.repository.sqldelight

import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.db.PluginPackageQueries
import com.lifeboard.shared.platform.SettingsStore
import com.lifeboard.shared.log.AppLogger

/**
 * [SettingsStore] 的 SQLDelight 实现（schema v26 的 `app_setting`）。
 *
 * 类型语义：
 * - 每个键保存 `value` 与 `valueType`（string/int/long/bool）；
 * - 类型化读取遇到类型不匹配时返回默认值并记录日志，不抛 ClassCastException；
 * - `putString` 覆盖已有键时会把类型改回 string，调用方应使用对应类型写入方法。
 */
class SqldelightSettingsStore(private val db: LifeBoardDb) : SettingsStore {

    private val q: PluginPackageQueries = db.pluginPackageQueries

    private fun readValue(key: String): String? =
        q.selectSettingValue(key).executeAsOneOrNull()

    private fun readType(key: String): String =
        q.selectSettingType(key).executeAsOneOrNull() ?: TYPE_STRING

    private fun write(key: String, value: String, type: String) {
        q.upsertSetting(key, value, type, System.currentTimeMillis())
    }

    override fun getString(key: String, default: String): String = readValue(key) ?: default

    override fun getInt(key: String, default: Int): Int {
        val raw = readValue(key) ?: return default
        if (readType(key) != TYPE_INT) {
            AppLogger.warn("设置 $key 类型不是 int，返回默认值")
            return default
        }
        return raw.toIntOrNull() ?: default
    }

    override fun getLong(key: String, default: Long): Long {
        val raw = readValue(key) ?: return default
        val type = readType(key)
        if (type != TYPE_LONG && type != TYPE_INT) {
            AppLogger.warn("设置 $key 类型不是 long/int，返回默认值")
            return default
        }
        return raw.toLongOrNull() ?: default
    }

    override fun getBoolean(key: String, default: Boolean): Boolean {
        val raw = readValue(key) ?: return default
        if (readType(key) != TYPE_BOOL) {
            AppLogger.warn("设置 $key 类型不是 bool，返回默认值")
            return default
        }
        return when (raw.lowercase()) {
            "true", "1" -> true
            "false", "0" -> false
            else -> default
        }
    }

    override fun putString(key: String, value: String) = write(key, value, TYPE_STRING)

    override fun putInt(key: String, value: Int) = write(key, value.toString(), TYPE_INT)

    override fun putLong(key: String, value: Long) = write(key, value.toString(), TYPE_LONG)

    override fun putBoolean(key: String, value: Boolean) = write(key, value.toString(), TYPE_BOOL)

    override fun remove(key: String) {
        q.deleteSetting(key)
    }

    override fun contains(key: String): Boolean = q.containsSetting(key).executeAsOne() > 0L

    companion object {
        const val TYPE_STRING = "string"
        const val TYPE_INT = "int"
        const val TYPE_LONG = "long"
        const val TYPE_BOOL = "bool"
    }
}
