package com.lifeboard.app.sync

import com.lifeboard.shared.plugin.fs.PluginFileSystem
import com.lifeboard.shared.plugin.js.JsPluginManifest
import org.json.JSONArray
import org.json.JSONObject
import uniffi.lifeboard_core.HostSyncTransport
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.Base64
import java.util.zip.ZipInputStream

/**
 * 插件包跨设备同步（Android 侧编排）。
 *
 * 远端布局与桌面端一致：
 * `{root}/packages/{deviceId}.json` 是每台设备的包清单，
 * `{root}/packages/{pluginId}/{contentHash}.jsplugin` 是内容寻址的包体。
 *
 * **只落盘、不信任**：下载的包写进插件目录后处于「待信任」状态，
 * 必须由用户在本机确认后才允许执行，信任不跨设备传播。
 */
internal class PluginPackageSync(
    private val fs: PluginFileSystem,
    private val transport: HostSyncTransport,
    private val onPackageWritten: (String) -> Unit = {},
) {

    data class Stats(val uploaded: Int, val downloaded: Int)

    fun run(root: String, deviceId: String): Stats {
        val base = AndroidSyncConfig.joinUrl(root, "packages")
        ensureDir(base)

        val local = localEntries()
        push(AndroidSyncConfig.joinUrl(base, "$deviceId.json"), encode(local))

        val indexes = mutableListOf(local)
        for (other in otherDeviceIds(root)) {
            val bytes = fetch(AndroidSyncConfig.joinUrl(base, "$other.json")) ?: continue
            indexes += decode(bytes)
        }
        val merged = merge(indexes)

        // 合并后的赢家可能是别台设备的新版本；本机字节须匹配身份和摘要才可上传。
        var uploaded = 0
        for (entry in merged) {
            val file = archiveOf(entry.pluginId) ?: continue
            if (file.length() != entry.size) continue
            val bytes = file.readBytes()
            if (!matches(entry, bytes)) continue
            ensureDir(AndroidSyncConfig.joinUrl(base, entry.pluginId))
            // 摘要版地址多一层 contentHash 目录，WebDAV PUT 不会自动建父目录
            if (!entry.manifestDigest.isNullOrEmpty()) {
                ensureDir(
                    AndroidSyncConfig.joinUrl(base, "${entry.pluginId}/${entry.contentHash}"),
                )
            }
            push(packageUrl(base, entry), bytes)
            // 旧内容哈希尚未有 legacy 路径时补写一份；manifest-only 更新不覆盖旧路径
            if (!entry.manifestDigest.isNullOrEmpty()) {
                val legacy = legacyPackageUrl(base, entry)
                if (legacy != packageUrl(base, entry) && fetch(legacy) == null) {
                    push(legacy, bytes)
                }
            }
            uploaded++
        }

        val have = local.map { it.pluginId to it.contentHash }.toSet()
        var downloaded = 0
        for (entry in merged) {
            if ((entry.pluginId to entry.contentHash) in have) continue
            // 不覆盖本机已有版本：可能已被信任并正在使用
            if (archiveOf(entry.pluginId) != null) continue
            val bytes = fetch(packageUrl(base, entry))
                ?: if (!entry.manifestDigest.isNullOrEmpty()) {
                    fetch(legacyPackageUrl(base, entry))
                } else {
                    null
                }
                ?: continue
            if (bytes.size.toLong() != entry.size) continue
            if (accept(entry, bytes)) downloaded++
        }

        return Stats(uploaded, downloaded)
    }

    private fun localEntries(): List<Entry> =
        fs.listArchives(PluginFileSystem.JS_SUFFIX).mapNotNull { name ->
            val archive = File(fs.pluginsRoot(), name)
            if (!archive.isFile || archive.length() > MAX_BYTES) return@mapNotNull null
            val files = runCatching { fs.readArchive(name) }.getOrNull() ?: return@mapNotNull null
            val manifestBytes = files[JsPluginManifest.MANIFEST_NAME]
                ?: return@mapNotNull null
            val manifestText = manifestBytes.toString(Charsets.UTF_8)
            val manifest = runCatching { JsPluginManifest.parse(manifestText) }.getOrNull()
                ?: return@mapNotNull null
            if (!safePluginId(manifest.id)) return@mapNotNull null
            Entry(
                pluginId = manifest.id,
                versionCode = manifest.versionCode.toLong(),
                contentHash = JsPluginManifest.computeContentHash(files),
                size = archive.length(),
                updatedAt = archive.lastModified(),
                manifestDigest = JsPluginManifest.manifestDigest(manifestBytes),
            )
        }

    private fun accept(entry: Entry, bytes: ByteArray): Boolean {
        // 校验全部在正式落地之前完成，目录监视器不能看见错误或未校验的包。
        if (!matches(entry, bytes)) return false
        val name = "${entry.pluginId}${PluginFileSystem.JS_SUFFIX}"
        if (fs.archiveExists(name)) return false
        return runCatching {
            fs.writeArchive(name, bytes)
            onPackageWritten(name)
            true
        }.getOrDefault(false)
    }

    private fun matches(entry: Entry, bytes: ByteArray): Boolean = runCatching {
        if (!safePluginId(entry.pluginId) || bytes.size.toLong() != entry.size ||
            bytes.size > MAX_BYTES
        ) return@runCatching false
        val files = LinkedHashMap<String, ByteArray>()
        var count = 0
        var total = 0L
        ZipInputStream(bytes.inputStream()).use { zip ->
            val buffer = ByteArray(8192)
            while (true) {
                val item = zip.nextEntry ?: break
                if (++count > PluginFileSystem.MAX_ENTRIES) return@runCatching false
                val name = item.name
                val keep = !item.isDirectory && PluginFileSystem.isSafeEntryName(name) &&
                    PluginFileSystem.isPackagedEntry(name)
                if (keep && files.containsKey(name)) return@runCatching false
                val out = if (keep) ByteArrayOutputStream() else null
                // nextEntry 会隐式解压并排空前一项；所有项必须在这里有界读完并计入预算。
                while (true) {
                    val limit = minOf(
                        buffer.size.toLong(),
                        PluginFileSystem.MAX_UNCOMPRESSED_BYTES - total + 1,
                    ).toInt()
                    val read = zip.read(buffer, 0, limit)
                    if (read < 0) break
                    total += read
                    if (total > PluginFileSystem.MAX_UNCOMPRESSED_BYTES) return@runCatching false
                    out?.write(buffer, 0, read)
                }
                if (out != null) files[name] = out.toByteArray()
            }
        }
        val manifestBytes = files[JsPluginManifest.MANIFEST_NAME]
            ?: return@runCatching false
        val text = manifestBytes.toString(Charsets.UTF_8)
        val manifest = JsPluginManifest.parse(text) ?: return@runCatching false
        val digestOk = entry.manifestDigest.isNullOrEmpty() ||
            JsPluginManifest.manifestDigest(manifestBytes).equals(entry.manifestDigest, ignoreCase = true)
        manifest.id == entry.pluginId && manifest.versionCode == entry.versionCode && digestOk &&
            JsPluginManifest.computeContentHash(files).equals(entry.contentHash, ignoreCase = true)
    }.getOrDefault(false)

    private fun safePluginId(id: String): Boolean =
        id.isNotBlank() && !id.endsWith('.') && !id.endsWith(' ') &&
            id.none { it == '/' || it == '\\' || it == ':' || it == '\u0000' }

    private fun archiveOf(pluginId: String): File? {
        if (!safePluginId(pluginId)) return null
        val file = File(fs.pluginsRoot(), "$pluginId${PluginFileSystem.JS_SUFFIX}")
        return file.takeIf { it.isFile }
    }

    private fun legacyPackageUrl(base: String, entry: Entry): String =
        AndroidSyncConfig.joinUrl(base, "${entry.pluginId}/${entry.contentHash}.jsplugin")

    private fun packageUrl(base: String, entry: Entry): String {
        val digest = entry.manifestDigest?.takeIf { it.isNotBlank() }
            ?: return legacyPackageUrl(base, entry)
        return AndroidSyncConfig.joinUrl(
            base,
            "${entry.pluginId}/${entry.contentHash}/$digest.jsplugin",
        )
    }

    private fun otherDeviceIds(root: String): List<String> {
        val bytes = fetch(AndroidSyncConfig.joinUrl(root, "devices.json")) ?: return emptyList()
        val list = runCatching { JSONObject(bytes.toString(Charsets.UTF_8)) }.getOrNull()
            ?: return emptyList()
        val array = list.optJSONArray("devices") ?: return emptyList()
        return (0 until array.length()).mapNotNull { array.optString(it).takeIf(String::isNotBlank) }
    }

    private fun ensureDir(url: String) {
        val json = JSONObject(transport.ensureDir(url))
        if (!json.optBoolean("ok")) throw IOException(json.optString("message", "创建插件包目录失败"))
    }

    private fun push(url: String, bytes: ByteArray) {
        val json = JSONObject(transport.put(url, bytes, null))
        if (!json.optBoolean("ok")) throw IOException(json.optString("message", "上传插件包失败"))
    }

    private fun fetch(url: String): ByteArray? {
        val json = JSONObject(transport.get(url))
        if (!json.optBoolean("ok")) throw IOException(json.optString("message", "读取插件包失败"))
        if (!json.optBoolean("found")) return null
        return Base64.getDecoder().decode(json.optString("data"))
    }

    private fun encode(entries: List<Entry>): ByteArray {
        val array = JSONArray()
        entries.forEach { entry ->
            array.put(
                JSONObject()
                    .put("pluginId", entry.pluginId)
                    .put("versionCode", entry.versionCode)
                    .put("contentHash", entry.contentHash)
                    .put("size", entry.size)
                    .put("updatedAt", entry.updatedAt)
                    .apply {
                        if (!entry.manifestDigest.isNullOrBlank()) {
                            put("manifestDigest", entry.manifestDigest)
                        }
                    },
            )
        }
        return JSONObject().put("packages", array).toString().toByteArray(Charsets.UTF_8)
    }

    private fun decode(bytes: ByteArray): List<Entry> {
        val root = runCatching { JSONObject(bytes.toString(Charsets.UTF_8)) }.getOrNull()
            ?: return emptyList()
        val array = root.optJSONArray("packages") ?: return emptyList()
        return (0 until array.length()).mapNotNull { index ->
            val item = array.optJSONObject(index) ?: return@mapNotNull null
            val id = item.optString("pluginId", item.optString("plugin_id"))
            val hash = item.optString("contentHash", item.optString("content_hash"))
            val size = item.optLong("size")
            if (!safePluginId(id) || !HASH.matches(hash) || size <= 0 || size > MAX_BYTES) {
                return@mapNotNull null
            }
            val digest = item.optString("manifestDigest", item.optString("manifest_digest"))
                .takeIf { it.isBlank() || HASH.matches(it) }
                ?.takeIf { it.isNotBlank() }
            Entry(
                id,
                item.optLong("versionCode", item.optLong("version_code")),
                hash,
                size,
                item.optLong("updatedAt", item.optLong("updated_at")),
                digest,
            )
        }
    }

    /** 同一插件取 (版本号, 更新时间, 内容哈希) 最大的条目，与 Rust 侧规则一致 */
    private fun merge(indexes: List<List<Entry>>): List<Entry> {
        val best = LinkedHashMap<String, Entry>()
        indexes.forEach { entries ->
            entries.forEach { entry ->
                val current = best[entry.pluginId]
                if (current == null || compare(entry, current) > 0) best[entry.pluginId] = entry
            }
        }
        return best.values.sortedBy { it.pluginId }
    }

    private fun compare(a: Entry, b: Entry): Int {
        if (a.versionCode != b.versionCode) return a.versionCode.compareTo(b.versionCode)
        if (a.updatedAt != b.updatedAt) return a.updatedAt.compareTo(b.updatedAt)
        val hash = a.contentHash.compareTo(b.contentHash)
        if (hash != 0) return hash
        return (a.manifestDigest ?: "").compareTo(b.manifestDigest ?: "")
    }

    private data class Entry(
        val pluginId: String,
        val versionCode: Long,
        val contentHash: String,
        val size: Long,
        val updatedAt: Long,
        val manifestDigest: String? = null,
    )

    private companion object {
        /** 单包上限，与 Rust `MAX_PACKAGE_BYTES` 一致 */
        const val MAX_BYTES = 2L * 1024 * 1024
        val HASH = Regex("[0-9a-fA-F]{64}")
    }
}
