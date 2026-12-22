package com.lifeboard.shared.plugin.fs

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.zip.ZipFile

/**
 * 内容寻址插件包存储路径与原子写（schema v26 配套）。
 *
 * 目录放在 `<baseDir>/plugin-store/`，与既有插件私有数据目录
 * `<baseDir>/plugins/<pluginId>` 分开，避免 `packages` 等子目录与插件 id 冲突。
 *
 * 桌面 Rust 侧同口径实现见 `src-tauri/src/platform/plugin_store.rs`。
 */
object PluginStorePaths {

    const val STORE_DIR = "plugin-store"
    const val PACKAGES_DIR = "packages"
    const val STAGING_DIR = "staging"
    const val EXTRACTED_DIR = "extracted"
    const val JS_SUFFIX = ".jsplugin"

    fun storeRoot(baseDir: File): File =
        File(baseDir, STORE_DIR).apply { mkdirs() }

    fun packagesDir(baseDir: File): File =
        File(storeRoot(baseDir), PACKAGES_DIR).apply { mkdirs() }

    fun stagingDir(baseDir: File): File =
        File(storeRoot(baseDir), STAGING_DIR).apply { mkdirs() }

    fun extractedDir(baseDir: File): File =
        File(storeRoot(baseDir), EXTRACTED_DIR).apply { mkdirs() }

    fun isValidBlobHash(hash: String): Boolean =
        hash.length == 64 && hash.all { it in '0'..'9' || it in 'a'..'f' }

    fun packagePath(baseDir: File, blobHash: String): File {
        require(isValidBlobHash(blobHash)) { "非法 blob 哈希：$blobHash" }
        return File(packagesDir(baseDir), "$blobHash$JS_SUFFIX")
    }

    fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val out = StringBuilder(digest.size * 2)
        for (byte in digest) {
            out.append(((byte.toInt() and 0xff) or 0x100).toString(16).substring(1))
        }
        return out.toString()
    }

    /** 原子写入内容寻址目录；已存在且大小一致则复用。 */
    fun storeBlobBytes(baseDir: File, blobHash: String, bytes: ByteArray): File {
        val target = packagePath(baseDir, blobHash)
        if (target.isFile && target.length() == bytes.size.toLong()) return target
        val temp = File(stagingDir(baseDir), "$blobHash$JS_SUFFIX.part")
        FileOutputStream(temp).use { out ->
            out.write(bytes)
            out.fd.sync()
        }
        if (target.exists()) target.delete()
        if (!temp.renameTo(target)) {
            temp.delete()
            // 某些文件系统 rename 偶发失败，退回复制后清理
            target.writeBytes(bytes)
            temp.delete()
        }
        return target
    }

    /** 复制旧包到内容寻址目录，返回 (blob_hash, 目标文件)。 */
    fun storeBlobFromFile(baseDir: File, source: File): Pair<String, File> {
        val bytes = source.readBytes()
        require(bytes.isNotEmpty()) { "插件包为空：${source.name}" }
        val hash = sha256Hex(bytes)
        return hash to storeBlobBytes(baseDir, hash, bytes)
    }

    /** 读取 ZIP 包内保留条目（与两端 `readArchive` 同口径的安全与体积上限）。 */
    fun readZipEntries(file: File, label: String): Map<String, ByteArray> {
        if (!file.isFile) throw IOException("插件包不存在：$label")
        val result = LinkedHashMap<String, ByteArray>()
        var total = 0L
        var count = 0
        ZipFile(file).use { zip ->
            val entries = zip.entries()
            while (entries.hasMoreElements()) {
                val entry = entries.nextElement()
                if (entry.isDirectory) continue
                if (++count > PluginFileSystem.MAX_ENTRIES) {
                    throw IOException("插件包条目数超过上限 ${PluginFileSystem.MAX_ENTRIES}")
                }
                val name = entry.name
                if (!PluginFileSystem.isSafeEntryName(name)) continue
                if (!PluginFileSystem.isPackagedEntry(name)) continue
                val bytes = zip.getInputStream(entry).use { it.readBytes() }
                total += bytes.size
                if (total > PluginFileSystem.MAX_UNCOMPRESSED_BYTES) {
                    throw IOException(
                        "插件包解压后超过 ${PluginFileSystem.MAX_UNCOMPRESSED_BYTES} 字节上限"
                    )
                }
                result[name] = bytes
            }
        }
        return result
    }

    /** 清理中断遗留的 `.part`（只清 staging，不动正式包）。 */
    fun cleanupStagingParts(baseDir: File) {
        stagingDir(baseDir).listFiles()
            ?.filter { it.isFile && it.name.endsWith(".part") }
            ?.forEach { it.delete() }
    }
}
