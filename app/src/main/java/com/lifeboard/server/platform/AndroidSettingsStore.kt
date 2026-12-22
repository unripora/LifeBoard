package com.lifeboard.server.platform

import android.content.Context
import com.lifeboard.server.db.DatabaseProviders
import com.lifeboard.shared.platform.SettingsStore
import com.lifeboard.shared.repository.sqldelight.SqldelightSettingsStore

/**
 * [SettingsStore] 的 Android 实现。
 *
 * Phase 2 起默认设置文件（`lifeboard_settings`）由 SQLite `app_setting` 承载：
 * 启动时先由 [LegacyStorageMigrator] 同步迁移，成功后把 [databaseBacked] 置为 true；
 * 其余命名偏好文件（`plugin_trust`、调度器 tags 等）仍落 `SharedPreferences`。
 * 迁移失败时保持 false，继续使用旧 SharedPreferences，避免半迁移状态。
 */
class AndroidSettingsStore(
    context: Context,
    private val fileName: String = DEFAULT_FILE,
) : SettingsStore {

    private val appContext = context.applicationContext

    private val databaseDelegate: SqldelightSettingsStore by lazy(LazyThreadSafetyMode.SYNCHRONIZED) {
        SqldelightSettingsStore(DatabaseProviders.database(appContext))
    }

    private fun prefs() = appContext.getSharedPreferences(fileName, Context.MODE_PRIVATE)

    private fun db(): SqldelightSettingsStore? =
        if (fileName == DEFAULT_FILE && databaseBacked) databaseDelegate else null

    override fun getString(key: String, default: String): String =
        db()?.getString(key, default) ?: (prefs().getString(key, default) ?: default)

    override fun getInt(key: String, default: Int): Int =
        db()?.getInt(key, default) ?: prefs().getInt(key, default)

    override fun getLong(key: String, default: Long): Long =
        db()?.getLong(key, default) ?: prefs().getLong(key, default)

    override fun getBoolean(key: String, default: Boolean): Boolean =
        db()?.getBoolean(key, default) ?: prefs().getBoolean(key, default)

    override fun putString(key: String, value: String) {
        db()?.putString(key, value) ?: prefs().edit().putString(key, value).apply()
    }

    override fun putInt(key: String, value: Int) {
        db()?.putInt(key, value) ?: prefs().edit().putInt(key, value).apply()
    }

    override fun putLong(key: String, value: Long) {
        db()?.putLong(key, value) ?: prefs().edit().putLong(key, value).apply()
    }

    override fun putBoolean(key: String, value: Boolean) {
        db()?.putBoolean(key, value) ?: prefs().edit().putBoolean(key, value).apply()
    }

    override fun remove(key: String) {
        db()?.remove(key) ?: prefs().edit().remove(key).apply()
    }

    override fun contains(key: String): Boolean =
        db()?.contains(key) ?: prefs().contains(key)

    companion object {
        const val DEFAULT_FILE = "lifeboard_settings"

        /** 迁移成功后由 [com.lifeboard.app.LifeBoardApp] 置为 true。 */
        @Volatile
        var databaseBacked: Boolean = false
    }
}
