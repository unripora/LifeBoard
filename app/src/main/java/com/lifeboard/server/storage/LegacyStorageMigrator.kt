package com.lifeboard.server.storage

import android.content.Context
import com.lifeboard.server.db.DatabaseProviders
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.platform.SettingsKeyTypes
import com.lifeboard.shared.plugin.fs.AndroidPluginFileSystem
import com.lifeboard.shared.plugin.fs.PluginFileSystem
import com.lifeboard.shared.plugin.fs.PluginStorePaths
import com.lifeboard.shared.plugin.js.JsPluginManifest
import java.io.File

/**
 * Android 侧旧存储 → SQLite（schema v26）的一次性迁移（Phase 1 准备）。
 *
 * - `lifeboard_settings` SharedPreferences → `app_setting`（保留原始类型，布尔键按共享类型契约规范化）；
 * - `plugin_trust` SharedPreferences + 旧 `files/js-plugins` 下的 `.jsplugin` 包
 *   → `plugin_package` / `plugin_package_version`，并把包复制到 `files/plugin-store/packages`；
 * - 旧信任命中才 trusted，否则 pending；迁移标志 `storage.migration.v26 = done` 仅全部成功后写。
 *
 * Phase 1 不切换运行时读取路径；旧 SharedPreferences 与旧包目录保持只读可用。
 */
object LegacyStorageMigrator {

    private const val MIGRATION_FLAG = "storage.migration.v26"
    private const val MANIFEST_PARSER_VERSION = 1L
    private const val SETTINGS_PREFS = "lifeboard_settings"
    private const val TRUST_PREFS = "plugin_trust"

    data class Report(
        val alreadyDone: Boolean = false,
        val settings: Int = 0,
        val packages: Int = 0,
        val trustedPackages: Int = 0,
        val skippedPackages: Int = 0,
    )

    fun migrate(context: Context): Report {
        val app = context.applicationContext
        val db = DatabaseProviders.database(app)
        val q = db.pluginPackageQueries
        if (q.selectSettingValue(MIGRATION_FLAG).executeAsOneOrNull() == "done") {
            return Report(alreadyDone = true)
        }

        val now = System.currentTimeMillis()
        val settingsRows = readSettingsRows(app)
        val trustPrefs = app.getSharedPreferences(TRUST_PREFS, Context.MODE_PRIVATE)
        val trustValues = trustPrefs.all
        val trustedKeys = decodeLegacySet(stringValue(trustValues["plugin_trust.trusted_identities"]))
        val installedNames = decodeLegacySet(stringValue(trustValues["plugin_trust.installed"]))

        val fs = AndroidPluginFileSystem(app.filesDir)
        val baseDir = app.filesDir
        val packageRows = ArrayList<PackageRow>()
        val versionRows = ArrayList<VersionRow>()
        var skipped = 0

        val archives = fs.listArchives(PluginFileSystem.JS_SUFFIX)
        // 迁移前做磁盘空间预检：旧包副本 + 留出数据库/日志余量，不足直接失败不写完成标志。
        val legacyBytes = archives.sumOf { archiveName ->
            runCatching { File(fs.pluginsRoot(), archiveName).length() }.getOrDefault(0L)
        }
        ensureDiskSpace(app, baseDir, legacyBytes)
        // 上次中断残留的 .part 先清掉
        runCatching { PluginStorePaths.cleanupStagingParts(baseDir) }
        for (archiveName in archives) {
            val archiveFile = File(fs.pluginsRoot(), archiveName)
            val bytes = runCatching { archiveFile.readBytes() }.getOrNull()
            if (bytes == null || bytes.isEmpty()) {
                skipped++
                continue
            }
            val files = runCatching { fs.readArchive(archiveName) }.getOrNull()
            if (files == null) {
                skipped++
                continue
            }
            val manifestBytes = files[JsPluginManifest.MANIFEST_NAME]
            if (manifestBytes == null) {
                skipped++
                continue
            }
            val manifestText = manifestBytes.toString(Charsets.UTF_8)
            val manifest = JsPluginManifest.parse(manifestText)
            if (manifest == null) {
                skipped++
                AppLogger.warn("迁移跳过无法解析的旧插件包：$archiveName")
                continue
            }
            val blobHash = PluginStorePaths.sha256Hex(bytes)
            val manifestDigest = PluginStorePaths.sha256Hex(manifestBytes)
            val contentHash = JsPluginManifest.computeContentHash(files).uppercase()
            val stored = runCatching { PluginStorePaths.storeBlobBytes(baseDir, blobHash, bytes) }
            if (stored.isFailure) {
                skipped++
                AppLogger.warn("迁移复制插件包失败：$archiveName：${stored.exceptionOrNull()?.message}")
                continue
            }

            val pluginId = manifest.id
            // 统一标准包名，保证后续 DB 优先盘点/运行时按 `{pluginId}.jsplugin` 能找到包
            val standardName = "$pluginId${PluginFileSystem.JS_SUFFIX}"
            if (archiveName != standardName) {
                val standardFile = File(fs.pluginsRoot(), standardName)
                if (!standardFile.isFile) {
                    runCatching { standardFile.writeBytes(bytes) }
                }
            }
            val trusted = trustedKeys.contains("$pluginId|$contentHash")
            val installed = installedNames.contains(pluginId)
            val previousVersion = prefsLong(trustPrefs, "plugin_trust.version_$pluginId")
            val highest = maxOf(previousVersion, if (trusted) manifest.versionCode else 0L)
            val trustState = when {
                trusted -> "trusted"
                installed -> "untrusted"
                else -> "none"
            }
            val activeHash = if (trusted) blobHash else null
            val pendingHash = if (trusted) null else blobHash
            val trustedAt = if (trusted) now else null

            packageRows += PackageRow(
                pluginId = pluginId,
                activeHash = activeHash,
                pendingHash = pendingHash,
                enabled = true,
                trustState = trustState,
                highestVersionCode = highest,
                installedAt = now,
                trustedAt = trustedAt,
                updatedAt = now,
            )
            versionRows += VersionRow(
                pluginId = pluginId,
                blobHash = blobHash,
                contentHash = contentHash,
                manifestDigest = manifestDigest,
                versionName = manifest.version,
                versionCode = manifest.versionCode,
                manifestJson = manifestText,
                logoDataUri = PluginPackageRecords.logoDataUri(manifest.logo, files),
                manifestParserVersion = MANIFEST_PARSER_VERSION,
                sizeBytes = bytes.size.toLong(),
                installedAt = now,
                trustedAt = trustedAt,
                revokedAt = null,
            )
        }

        db.transaction {
            settingsRows.forEach { row ->
                q.upsertSetting(row.key, row.value, row.valueType, now)
            }
            packageRows.forEach { row ->
                q.upsertPluginPackage(
                    row.pluginId,
                    row.activeHash,
                    row.pendingHash,
                    if (row.enabled) 1L else 0L,
                    row.trustState,
                    row.highestVersionCode,
                    row.installedAt,
                    row.trustedAt,
                    row.updatedAt,
                )
            }
            versionRows.forEach { row ->
                q.upsertPluginVersion(
                    row.pluginId,
                    row.blobHash,
                    row.contentHash,
                    row.manifestDigest,
                    row.versionName,
                    row.versionCode,
                    row.manifestJson,
                    row.logoDataUri,
                    row.manifestParserVersion,
                    row.sizeBytes,
                    row.installedAt,
                    row.trustedAt,
                    row.revokedAt,
                )
            }
            q.upsertSetting(MIGRATION_FLAG, "done", SettingsKeyTypes.STRING, now)
        }
        runCatching { PluginStorePaths.cleanupStagingParts(baseDir) }

        return Report(
            alreadyDone = false,
            settings = settingsRows.size,
            packages = packageRows.size,
            trustedPackages = packageRows.count { it.trustState == "trusted" },
            skippedPackages = skipped,
        )
    }

    private fun ensureDiskSpace(context: Context, baseDir: File, legacyBytes: Long) {
        val required = legacyBytes + maxOf(8L * 1024 * 1024, legacyBytes / 5)
        val available = runCatching {
            android.os.StatFs(baseDir.absolutePath).availableBytes
        }.getOrNull() ?: return
        if (available < required) {
            throw IllegalStateException(
                "迁移存储空间不足：需要约 ${required / 1024 / 1024} MB，可用 ${available / 1024 / 1024} MB",
            )
        }
        // 不阻塞调用方；仅确认应用私有目录可写
        if (!baseDir.canWrite()) {
            throw IllegalStateException("应用私有目录不可写：${baseDir.absolutePath}")
        }
    }

    private fun readSettingsRows(context: Context): List<SettingRow> {
        val prefs = context.getSharedPreferences(SETTINGS_PREFS, Context.MODE_PRIVATE)
        val rows = ArrayList<SettingRow>()
        for ((key, raw) in prefs.all) {
            if (key.startsWith("plugin_trust.") || raw == null) continue
            val (value, type) = when (raw) {
                is Boolean -> raw.toString() to SettingsKeyTypes.BOOL
                is Int -> raw.toString() to SettingsKeyTypes.INT
                is Long -> raw.toString() to SettingsKeyTypes.LONG
                is Float -> raw.toString() to SettingsKeyTypes.STRING
                is String -> SettingsKeyTypes.normalize(key, raw)
                else -> raw.toString() to SettingsKeyTypes.STRING
            }
            rows += SettingRow(key, value, type)
        }
        return rows
    }

    private fun prefsLong(prefs: android.content.SharedPreferences, key: String): Long = when (val raw = prefs.all[key]) {
        is Long -> raw
        is Int -> raw.toLong()
        is String -> raw.toLongOrNull() ?: 0L
        else -> 0L
    }

    private fun stringValue(raw: Any?): String = when (raw) {
        null -> ""
        is String -> raw
        else -> raw.toString()
    }

    /** 旧集合用 `\n` 分隔；同时兼容历史损坏值里的字面量 `\u000a`。 */
    private fun decodeLegacySet(raw: String): Set<String> =
        raw.split('\n', '\r')
            .flatMap { it.split("\\u000a") }
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .toSet()

    private data class SettingRow(val key: String, val value: String, val valueType: String)

    private data class PackageRow(
        val pluginId: String,
        val activeHash: String?,
        val pendingHash: String?,
        val enabled: Boolean,
        val trustState: String,
        val highestVersionCode: Long,
        val installedAt: Long,
        val trustedAt: Long?,
        val updatedAt: Long,
    )

    private data class VersionRow(
        val pluginId: String,
        val blobHash: String,
        val contentHash: String,
        val manifestDigest: String,
        val versionName: String,
        val versionCode: Long,
        val manifestJson: String,
        val logoDataUri: String,
        val manifestParserVersion: Long,
        val sizeBytes: Long,
        val installedAt: Long,
        val trustedAt: Long?,
        val revokedAt: Long?,
    )
}
