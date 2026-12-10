package com.lifeboard.app.sync

import android.util.Base64
import com.lifeboard.shared.plugin.fs.AndroidPluginFileSystem
import com.lifeboard.shared.plugin.fs.PluginFileSystem
import com.lifeboard.shared.plugin.js.JsPluginManifest
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException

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
    private val fs: AndroidPluginFileSystem,
    private val transport: OkHttpSyncTransport,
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

        var uploaded = 0
        for (entry in merged) {
            val file = archiveOf(entry.pluginId) ?: continue
            if (file.length() != entry.size) continue
            push(packageUrl(base, entry), file.readBytes())
            uploaded++
        }

        val have = local.map { it.pluginId to it.contentHash }.toSet()
        var downloaded = 0
        for (entry in merged) {
            if ((entry.pluginId to entry.contentHash) in have) continue
            // 不覆盖本机已有版本：可能已被信任并正在使用
            if (archiveOf(entry.pluginId) != null) continue
            val bytes = fetch(packageUrl(base, entry)) ?: continue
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
            val manifestText = files[JsPluginManifest.MANIFEST_NAME]?.toString(Charsets.UTF_8)
                ?: return@mapNotNull null
            val manifest = runCatching { JsPluginManifest.parse(manifestText) }.getOrNull()
                ?: return@mapNotNull null
            Entry(
                pluginId = manifest.id,
                versionCode = manifest.versionCode.toLong(),
                contentHash = JsPluginManifest.computeContentHash(files),
                size = archive.length(),
                updatedAt = archive.lastModified(),
            )
        }

    private fun accept(entry: Entry, bytes: ByteArray): Boolean {
        val name = "${entry.pluginId}${PluginFileSystem.JS_SUFFIX}"
        return runCatching {
            fs.writeArchive(name, bytes)
            // 包内 id 必须与清单一致，否则删掉，避免挂错名字
            val files = fs.readArchive(name)
            val text = files[JsPluginManifest.MANIFEST_NAME]?.toString(Charsets.UTF_8)
                ?: return@runCatching false
            val parsed = JsPluginManifest.parse(text) ?: return@runCatching false
            if (parsed.id != entry.pluginId) {
                fs.deleteArchive(name)
                return@runCatching false
            }
            true
        }.getOrDefault(false)
    }

    private fun archiveOf(pluginId: String): File? {
        if (pluginId.isBlank() || pluginId.contains('/') || pluginId.contains('\\')) return null
        val file = File(fs.pluginsRoot(), "$pluginId${PluginFileSystem.JS_SUFFIX}")
        return file.takeIf { it.isFile }
    }

    private fun packageUrl(base: String, entry: Entry): String =
        AndroidSyncConfig.joinUrl(base, "${entry.pluginId}/${entry.contentHash}.jsplugin")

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
        return Base64.decode(json.optString("data"), Base64.NO_WRAP)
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
                    .put("updatedAt", entry.updatedAt),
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
            val id = item.optString("pluginId")
            val hash = item.optString("contentHash")
            val size = item.optLong("size")
            if (id.isBlank() || hash.isBlank() || size <= 0 || size > MAX_BYTES) return@mapNotNull null
            Entry(id, item.optLong("versionCode"), hash, size, item.optLong("updatedAt"))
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
        return a.contentHash.compareTo(b.contentHash)
    }

    private data class Entry(
        val pluginId: String,
        val versionCode: Long,
        val contentHash: String,
        val size: Long,
        val updatedAt: Long,
    )

    private companion object {
        /** 单包上限，与 Rust `MAX_PACKAGE_BYTES` 一致 */
        const val MAX_BYTES = 2L * 1024 * 1024
    }
}
