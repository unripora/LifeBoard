package com.lifeboard.server.storage

import android.content.Context
import com.lifeboard.server.db.DatabaseProviders
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.plugin.fs.AndroidPluginFileSystem
import com.lifeboard.shared.plugin.fs.PluginFileSystem
import com.lifeboard.shared.plugin.fs.PluginStorePaths
import com.lifeboard.shared.plugin.js.JsPluginManifest
import com.lifeboard.shared.repository.sqldelight.SqldelightPluginPackageStore
import java.io.File

/**
 * Android 侧 Phase 2 过渡期的插件包 DB 记录写入。
 *
 * 在安装/覆盖/同步下载后，除了沿用旧 `js-plugins` 目录下的 `.jsplugin` 文件路径
 * （运行时仍使用），同时把包复制到 `plugin-store/packages` 并写入
 * `plugin_package` / `plugin_package_version`，供新的 DB 信任判定使用。
 */
object PluginPackageRecords {

    private const val MANIFEST_PARSER_VERSION = 1L

    private fun store(context: Context): SqldelightPluginPackageStore =
        SqldelightPluginPackageStore(DatabaseProviders.database(context.applicationContext))

    private fun fs(context: Context): AndroidPluginFileSystem =
        AndroidPluginFileSystem(context.applicationContext.filesDir)

    /** 把已落盘的包登记为 pending（不自动信任、不覆盖 active）。 */
    fun recordPendingFromArchive(context: Context, archiveName: String): Boolean {
        val app = context.applicationContext
        return runCatching {
            val fileSystem = fs(app)
            val archive = File(fileSystem.pluginsRoot(), archiveName)
            if (!archive.isFile) return@runCatching false
            val bytes = archive.readBytes()
            if (bytes.isEmpty()) return@runCatching false
            val files = fileSystem.readArchive(archiveName)
            val manifestBytes = files[JsPluginManifest.MANIFEST_NAME] ?: return@runCatching false
            val manifestText = manifestBytes.toString(Charsets.UTF_8)
            val manifest = JsPluginManifest.parse(manifestText) ?: return@runCatching false
            val logoDataUri = logoDataUri(manifest.logo, files)
            val blobHash = PluginStorePaths.sha256Hex(bytes)
            PluginStorePaths.storeBlobBytes(app.filesDir, blobHash, bytes)
            val contentHash = JsPluginManifest.computeContentHash(files).uppercase()
            val manifestDigest = JsPluginManifest.manifestDigest(manifestBytes)
            val now = System.currentTimeMillis()
            store(app).markPending(
                SqldelightPluginPackageStore.VersionRecord(
                    pluginId = manifest.id,
                    blobHash = blobHash,
                    contentHash = contentHash,
                    manifestDigest = manifestDigest,
                    versionName = manifest.version,
                    versionCode = manifest.versionCode,
                    manifestJson = manifestText,
                    logoDataUri = logoDataUri,
                    manifestParserVersion = MANIFEST_PARSER_VERSION,
                    sizeBytes = bytes.size.toLong(),
                    installedAt = now,
                    trustedAt = null,
                    revokedAt = null,
                ),
                now,
            )
            true
        }.onFailure {
            AppLogger.warn("登记插件包 DB 失败（$archiveName）：${it.message}")
        }.getOrDefault(false)
    }

    /** 与 Rust `logo_data_uri` 同口径：只接受 `web/` 下不超过 128KB 的图片。 */
    internal fun logoDataUri(logo: String?, files: Map<String, ByteArray>): String {
        val path = logo?.trim().orEmpty()
        if (path.isEmpty()) return ""
        val bytes = files[path] ?: return ""
        if (bytes.size > 128 * 1024) return ""
        val ext = path.substringAfterLast('.', "").lowercase()
        val mime = when (ext) {
            "svg" -> "image/svg+xml"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            else -> "image/png"
        }
        return "data:$mime;base64," + android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
    }

    /** 信任指定 pluginId + 内容哈希对应的版本（优先 pending 指针）。 */
    fun trustIdentity(context: Context, pluginId: String, signatureHashes: Set<String>): Boolean {
        val app = context.applicationContext
        return runCatching {
            val packageStore = store(app)
            val pkg = packageStore.getPackage(pluginId) ?: return@runCatching false
            val normalized = signatureHashes.map { it.trim().uppercase() }.toSet()
            if (normalized.isEmpty()) return@runCatching false
            val versions = packageStore.listVersions(pluginId)
            val candidate = versions.firstOrNull {
                it.blobHash == pkg.pendingHash && normalized.contains(it.contentHash.uppercase())
            } ?: versions.firstOrNull { normalized.contains(it.contentHash.uppercase()) }
                ?: return@runCatching false
            packageStore.trustPending(pluginId, candidate.blobHash) != null
        }.onFailure {
            AppLogger.warn("DB 信任插件失败（$pluginId）：${it.message}")
        }.getOrDefault(false)
    }

    fun revokeTrust(context: Context, pluginId: String) {
        runCatching { store(context).revokeTrust(pluginId) }
            .onFailure { AppLogger.warn("DB 撤销信任失败（$pluginId）：${it.message}") }
    }

    fun deletePlugin(context: Context, pluginId: String) {
        runCatching { store(context).deletePlugin(pluginId) }
            .onFailure { AppLogger.warn("DB 删除插件包记录失败（$pluginId）：${it.message}") }
    }

    /** 删除一个待处理包对应的 DB 记录；若该 pluginId 已处于 trusted 则不动。 */
    fun deletePendingArchive(context: Context, archiveName: String) {
        val app = context.applicationContext
        val fileSystem: PluginFileSystem = fs(app)
        val archive = File(fileSystem.pluginsRoot(), archiveName)
        if (!archive.isFile) return
        val pluginId = runCatching {
            val files = fileSystem.readArchive(archiveName)
            val text = files[JsPluginManifest.MANIFEST_NAME]?.toString(Charsets.UTF_8) ?: return@runCatching null
            JsPluginManifest.parse(text)?.id
        }.getOrNull() ?: archiveName.substringBeforeLast('.')
        val packageStore = store(app)
        val pkg = packageStore.getPackage(pluginId) ?: return
        if (pkg.trustState == SqldelightPluginPackageStore.TRUST_TRUSTED) return
        deletePlugin(app, pluginId)
    }
}
