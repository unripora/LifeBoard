package com.lifeboard.app.sync

import com.lifeboard.shared.plugin.fs.AndroidPluginFileSystem
import com.lifeboard.shared.plugin.fs.PluginFileSystem
import com.lifeboard.shared.plugin.js.JsPluginManifest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import uniffi.lifeboard_core.HostSyncTransport
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.Base64
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class PluginPackageSyncTest {
    @get:Rule val temp = TemporaryFolder()

    private data class Package(val version: Long, val hash: String, val bytes: ByteArray)

    private class MemoryTransport : HostSyncTransport {
        val objects = mutableMapOf<String, ByteArray>()
        private val dirs = mutableSetOf(ROOT)

        override fun ensureDir(url: String): String {
            check(url.substringBeforeLast('/') in dirs) { "父目录不存在：$url" }
            dirs += url
            return """{"ok":true}"""
        }

        override fun get(url: String): String {
            val bytes = objects[url] ?: return """{"ok":true,"found":false}"""
            return JSONObject().put("ok", true).put("found", true)
                .put("data", Base64.getEncoder().encodeToString(bytes)).toString()
        }

        override fun put(url: String, body: ByteArray, ifMatch: String?): String {
            check(url.substringBeforeLast('/') in dirs) { "WebDAV PUT 缺少父目录：$url" }
            objects[url] = body
            return """{"ok":true}"""
        }

        fun seed(remote: Package, bytes: ByteArray = remote.bytes, legacy: Boolean = false) {
            objects["$ROOT/devices.json"] = """{"devices":["dev-b"]}""".toByteArray()
            val entry = JSONObject().put("size", remote.bytes.size)
            if (legacy) {
                entry.put("plugin_id", "demo").put("version_code", remote.version)
                    .put("content_hash", remote.hash).put("updated_at", remote.version)
            } else {
                entry.put("pluginId", "demo").put("versionCode", remote.version)
                    .put("contentHash", remote.hash).put("updatedAt", remote.version)
            }
            objects["$ROOT/packages/dev-b.json"] = JSONObject()
                .put("packages", JSONArray().put(entry)).toString().toByteArray()
            objects["$ROOT/packages/demo/${remote.hash}.jsplugin"] = bytes
        }
    }

    private fun fs(): AndroidPluginFileSystem = AndroidPluginFileSystem(temp.newFolder())

    private fun archive(version: Long, script: String): Package {
        val files = linkedMapOf(
            "manifest.json" to """{"id":"demo","versionCode":$version,"entry":"main.js","apiVersion":1}""".toByteArray(),
            "main.js" to script.toByteArray(),
        )
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { zip ->
            files.forEach { (name, bytes) ->
                val entry = ZipEntry(name).apply {
                    method = ZipEntry.STORED
                    size = bytes.size.toLong()
                    compressedSize = size
                    crc = CRC32().apply { update(bytes) }.value
                    time = 0L
                }
                zip.putNextEntry(entry)
                zip.write(bytes)
                zip.closeEntry()
            }
        }
        return Package(version, JsPluginManifest.computeContentHash(files), out.toByteArray())
    }

    @Test
    fun `相同长度旧版本不能污染新版本地址且会创建插件目录`() {
        val fs = fs()
        val old = archive(1, "export const value = 1;")
        val new = archive(2, "export const value = 2;")
        assertEquals(old.bytes.size, new.bytes.size)
        fs.writeArchive("demo.jsplugin", old.bytes)
        val transport = MemoryTransport().apply { seed(new) }

        val stats = PluginPackageSync(fs, transport).run(ROOT, "dev-a")

        assertEquals(0, stats.uploaded)
        assertEquals(0, stats.downloaded)
        assertArrayEquals(new.bytes, transport.objects["$ROOT/packages/demo/${new.hash}.jsplugin"])
        assertFalse(transport.objects.containsKey("$ROOT/packages/demo/${old.hash}.jsplugin"))
        assertArrayEquals(old.bytes, File(fs.pluginsRoot(), "demo.jsplugin").readBytes())
        val index = JSONObject(transport.objects.getValue("$ROOT/packages/dev-a.json").toString(Charsets.UTF_8))
            .getJSONArray("packages").getJSONObject(0)
        assertTrue(index.has("pluginId"))
        assertFalse(index.has("plugin_id"))
    }

    @Test
    fun `首次上传会先创建WebDAV插件子目录`() {
        val fs = fs()
        val local = archive(1, "export const value = 1;")
        fs.writeArchive("demo.jsplugin", local.bytes)
        val transport = MemoryTransport()

        assertEquals(1, PluginPackageSync(fs, transport).run(ROOT, "dev-a").uploaded)
        assertArrayEquals(local.bytes, transport.objects["$ROOT/packages/demo/${local.hash}.jsplugin"])
    }

    @Test
    fun `下载同长度错误内容时不会生成可扫描包`() {
        val fs = fs()
        val expected = archive(2, "export const value = 2;")
        val wrong = archive(2, "export const value = 1;")
        assertEquals(expected.bytes.size, wrong.bytes.size)
        val transport = MemoryTransport().apply { seed(expected, wrong.bytes) }

        val stats = PluginPackageSync(fs, transport).run(ROOT, "dev-a")

        assertEquals(0, stats.downloaded)
        assertTrue(File(fs.pluginsRoot()).listFiles().orEmpty().isEmpty())
    }

    @Test
    fun `下载前同时核对manifest版本`() {
        val fs = fs()
        val actual = archive(2, "export const value = 2;")
        val transport = MemoryTransport().apply { seed(actual.copy(version = 3)) }

        assertEquals(0, PluginPackageSync(fs, transport).run(ROOT, "dev-a").downloaded)
        assertFalse(fs.archiveExists("demo.jsplugin"))
    }

    @Test
    fun `可以读取新驼峰清单并落地正确内容`() {
        assertValidDownload(legacy = false)
    }

    @Test
    fun `兼容已同步的桌面snake_case清单`() {
        assertValidDownload(legacy = true)
    }

    private fun assertValidDownload(legacy: Boolean) {
        val fs = fs()
        val expected = archive(2, "export const value = 2;")
        val transport = MemoryTransport().apply { seed(expected, legacy = legacy) }

        val stats = PluginPackageSync(fs, transport).run(ROOT, "dev-a")

        assertEquals(1, stats.downloaded)
        assertArrayEquals(expected.bytes, File(fs.pluginsRoot(), "demo.jsplugin").readBytes())
    }

    @Test
    fun `损坏zip不会留下一直阻止重试的包`() {
        val fs = fs()
        val expected = archive(2, "export const value = 2;")
        val transport = MemoryTransport().apply { seed(expected, ByteArray(expected.bytes.size)) }

        assertEquals(0, PluginPackageSync(fs, transport).run(ROOT, "dev-a").downloaded)
        assertFalse(fs.archiveExists("demo.jsplugin"))
        transport.seed(expected)
        assertEquals(1, PluginPackageSync(fs, transport).run(ROOT, "dev-a").downloaded)
    }

    @Test
    fun `忽略项超过总解压上限时拒绝落地`() {
        for (ignoredName in listOf("ignored.bin", "../ignored.bin", "directory/")) {
            val files = linkedMapOf(
                "manifest.json" to """{"id":"demo","versionCode":2,"entry":"main.js","apiVersion":1}""".toByteArray(),
                "main.js" to "export const value = 2;".toByteArray(),
            )
            val out = ByteArrayOutputStream()
            ZipOutputStream(out).use { zip ->
                // 放在有效文件之前，确保下一次 nextEntry 不能隐式跳过这段解压预算。
                zip.putNextEntry(ZipEntry(ignoredName))
                val chunk = ByteArray(8192)
                repeat((PluginFileSystem.MAX_UNCOMPRESSED_BYTES / chunk.size).toInt() + 1) {
                    zip.write(chunk)
                }
                zip.closeEntry()
                files.forEach { (name, bytes) ->
                    zip.putNextEntry(ZipEntry(name))
                    zip.write(bytes)
                    zip.closeEntry()
                }
            }
            val remote = Package(2, JsPluginManifest.computeContentHash(files), out.toByteArray())
            assertTrue("夹具压缩后必须小于传输上限", remote.bytes.size < 2 * 1024 * 1024)
            val fs = fs()
            val transport = MemoryTransport().apply { seed(remote) }

            assertEquals(ignoredName, 0, PluginPackageSync(fs, transport).run(ROOT, "dev-a").downloaded)
            assertFalse(ignoredName, fs.archiveExists("demo.jsplugin"))
        }
    }

    @Test
    fun `目录条目也计入条目数量上限`() {
        val files = linkedMapOf(
            "manifest.json" to """{"id":"demo","versionCode":2,"entry":"main.js","apiVersion":1}""".toByteArray(),
            "main.js" to "export const value = 2;".toByteArray(),
        )
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { zip ->
            repeat(PluginFileSystem.MAX_ENTRIES + 1) {
                zip.putNextEntry(ZipEntry("directory-$it/"))
                zip.closeEntry()
            }
            files.forEach { (name, bytes) ->
                zip.putNextEntry(ZipEntry(name))
                zip.write(bytes)
                zip.closeEntry()
            }
        }
        val remote = Package(2, JsPluginManifest.computeContentHash(files), out.toByteArray())
        val fs = fs()
        val transport = MemoryTransport().apply { seed(remote) }

        assertEquals(0, PluginPackageSync(fs, transport).run(ROOT, "dev-a").downloaded)
        assertFalse(fs.archiveExists("demo.jsplugin"))
    }

    private companion object {
        const val ROOT = "https://relay.test/root"
    }
}
