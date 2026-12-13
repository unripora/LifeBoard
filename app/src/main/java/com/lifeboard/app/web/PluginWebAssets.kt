package com.lifeboard.app.web

import com.lifeboard.shared.plugin.fs.PluginFileSystem
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.util.zip.ZipFile

/**
 * 插件网页（`http://lbplugin.localhost/<pluginId>/<path>`）的路径解析。
 *
 * ## 为什么需要
 *
 * 前端统一用这个 origin 加载插件网页（`web/src/plugin-iframe/PluginFrame.tsx`），
 * 插件详情页与沉浸式 Surface 用的都是它。桌面端由 Rust 注册 `lbplugin` 协议处理；
 * Android 的 WebView 没有对应的协议注册，必须在 `shouldInterceptRequest` 里按同一套
 * 规则回包，否则请求落到 `127.0.0.1:80` 被拒（`ERR_CONNECTION_REFUSED`）。
 *
 * ## 与桌面协议的关系
 *
 * 路径形态、扩展名白名单、MIME 与引导脚本注入都对齐
 * `src-tauri/src/plugins/protocol.rs` 与 `src-tauri/src/platform/files.rs`
 * （`is_web_asset` / `content_type` / `inject_runtime`）。
 */
object PluginWebPath {

    /** 插件网页的固定 host，与前端 `PLUGIN_ORIGIN` 一致 */
    const val HOST = "lbplugin.localhost"

    /** 没有相对路径时的入口文件 */
    private const val ENTRY = "index.html"

    /**
     * 允许从包内 `web/` 提供的扩展名，与 Rust `files::is_web_asset` 逐条对齐。
     *
     * 不止「能显示」的格式：前端构建产物常见 `map`/`txt`，部分库只出 `ttf`/`otf`，
     * 压缩/解码库带 `wasm`，网页素材还可能有音视频。
     */
    private val ALLOWED_EXTENSIONS = setOf(
        "html", "htm", "css", "js", "mjs", "svg", "png", "jpg", "jpeg", "gif", "webp",
        "avif", "ico", "woff", "woff2", "ttf", "otf", "wasm", "map", "json", "txt",
        "mp3", "wav", "ogg", "oga", "m4a", "webm", "mp4",
    )

    /** 一次合法的插件网页请求：插件 id + 包内相对路径（不含 `web/` 前缀） */
    data class Target(val pluginId: String, val asset: String)

    /** 是否由本机插件网页协议处理 */
    fun isPluginHost(host: String?): Boolean = host == HOST

    /**
     * 解析请求路径。
     *
     * `/<pluginId>/<relativePath>`：`pluginId` 取第一段，其余是包内相对路径；
     * `/<pluginId>/` 与 `/<pluginId>/index.html` 都落到 `web/index.html`。
     *
     * 空 `pluginId`、`..`、绝对路径、盘符与白名单外的扩展名一律返回 null——调用方
     * 统一按 404 处理，不把「非法」与「不存在」的判定细节透给页面。
     */
    fun parse(path: String): Target? {
        val trimmed = path.trimStart('/')
        val slash = trimmed.indexOf('/')
        if (slash <= 0) return null
        val pluginId = trimmed.substring(0, slash)
        if (!PluginFileSystem.isSafeEntryName(pluginId)) return null
        val rest = trimmed.substring(slash + 1)
        val asset = if (rest.isEmpty()) ENTRY else rest
        if (!PluginFileSystem.isSafeEntryName(asset)) return null
        if (!isAllowedAsset(asset)) return null
        return Target(pluginId, asset)
    }

    /** 扩展名是否在白名单内 */
    fun isAllowedAsset(asset: String): Boolean =
        asset.substringAfterLast('.', "").lowercase() in ALLOWED_EXTENSIONS

    /**
     * 扩展名 → Content-Type，与桌面 `protocol.rs::content_type` 同一张表。
     *
     * 文本类型带 `charset=utf-8`：不带时 WebView 会按默认编码解析，中文变乱码。
     */
    fun mimeType(asset: String): String =
        when (asset.substringAfterLast('.', "").lowercase()) {
            "html", "htm" -> "text/html; charset=utf-8"
            "js", "mjs" -> "text/javascript; charset=utf-8"
            "css" -> "text/css; charset=utf-8"
            "json", "map" -> "application/json; charset=utf-8"
            "txt" -> "text/plain; charset=utf-8"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "gif" -> "image/gif"
            "webp" -> "image/webp"
            "avif" -> "image/avif"
            "ico" -> "image/x-icon"
            "woff2" -> "font/woff2"
            "woff" -> "font/woff"
            "ttf" -> "font/ttf"
            "otf" -> "font/otf"
            "wasm" -> "application/wasm"
            "mp3" -> "audio/mpeg"
            "wav" -> "audio/wav"
            "ogg", "oga" -> "audio/ogg"
            "m4a", "mp4" -> "audio/mp4"
            else -> "application/octet-stream"
        }

    /** 去掉参数后的裸 MIME，`WebResourceResponse` 只认这一段 */
    fun bareMime(asset: String): String = mimeType(asset).substringBefore(';')

    /** 文本资源返回 `utf-8`；二进制必须返回 null，否则会被按文本解码 */
    fun charset(asset: String): String? =
        if (mimeType(asset).contains("charset=")) "utf-8" else null
}

/**
 * 插件网页的运行时引导：脚本本体与 HTML 注入。
 *
 * 桌面在 `protocol.rs` 里做两件事：把引导脚本作为 `/__lb/runtime.js` 返回、
 * 并在文档响应前注入 `<script src=... data-p=...>`。Android 没有协议注册，
 * 这两件事必须在拦截器里补上，否则 iframe 里的 `window.lifeboard` 不存在，
 * 插件网页脚本会直接报错。
 *
 * 脚本内容存放在 assets：`plugin-runtime.js`，与桌面 `RUNTIME_SOURCE`
 * （`include_str!` 读 `web/src/plugin-iframe/runtime-source.js`）保持一致。
 */
object PluginRuntime {

    /** assets 下的文件名；内容与桌面 `RUNTIME_SOURCE` 保持同步 */
    const val ASSET_NAME = "plugin-runtime.js"

    /** 引导脚本在协议 origin 下的路径（相对 host），与桌面 `RUNTIME_PATH` 一致 */
    const val RUNTIME_PATH = "__lb/runtime.js"

    /** 调用超时毫秒数，与桌面 `RUNTIME_TIMEOUT_MS` 一致 */
    const val TIMEOUT_MS = 30_000L

    private const val TIMEOUT_PLACEHOLDER = "__LB_TIMEOUT__"

    /** 把 `__LB_TIMEOUT__` 替换成毫秒数；与桌面 `runtime_script()` 同一做法 */
    fun prepare(raw: String): String = raw.replace(TIMEOUT_PLACEHOLDER, TIMEOUT_MS.toString())

    /** 请求路径是否就是引导脚本（`/__lb/runtime.js`） */
    fun isRuntimePath(path: String?): Boolean =
        path != null && path.trimStart('/') == RUNTIME_PATH

    /** 是否需要注入引导脚本的文档（html/htm），与桌面 `is_document` 一致 */
    fun isDocument(asset: String): Boolean =
        asset.substringAfterLast('.', "").lowercase() in DOCUMENT_EXTENSIONS

    /**
     * 注入引导脚本，顺序与桌面 `inject_runtime` 一致：
     * `<head` 之后 → `<html` 之后 → 放在最前面。
     */
    fun inject(html: String, pluginId: String): String {
        val tag = """<script src="/$RUNTIME_PATH" data-p="${escapeAttr(pluginId)}"></script>"""
        findTagEnd(html, "<head")?.let { return html.substring(0, it) + tag + html.substring(it) }
        findTagEnd(html, "<html")?.let { return html.substring(0, it) + tag + html.substring(it) }
        return tag + html
    }

    /**
     * 找到以 `prefix` 开头的第一个标签的结束位置（跳过引号里的 `>`）。
     *
     * 与桌面 `find_tag_end` 同语义：从标签起始位置逐字节扫描，遇到不在引号内的
     * `>` 即返回其下一个位置。
     */
    private fun findTagEnd(html: String, prefix: String): Int? {
        val start = html.indexOf(prefix, ignoreCase = true)
        if (start < 0) return null
        var quote: Char? = null
        for (index in start until html.length) {
            val ch = html[index]
            when {
                ch == '"' || ch == '\'' ->
                    quote = if (quote == ch) null else if (quote == null) ch else quote
                ch == '>' && quote == null -> return index + 1
            }
        }
        return null
    }

    /** 属性值转义，与桌面 `escape_attr` 同一张表 */
    private fun escapeAttr(value: String): String = buildString(value.length) {
        value.forEach { ch ->
            when (ch) {
                '&' -> append("&amp;")
                '"' -> append("&quot;")
                '<' -> append("&lt;")
                '>' -> append("&gt;")
                '\'' -> append("&#39;")
                else -> append(ch)
            }
        }
    }

    private val DOCUMENT_EXTENSIONS = setOf("html", "htm")
}

/**
 * 插件包 `web/` 静态资源的读取（`lbplugin` 协议的数据来源）。
 *
 * @param fileSystem 插件包文件系统；复用它提供的根目录与「包内路径是否安全」规则
 * @param trustedArchive 按 pluginId 取**已信任**插件的包文件名，未信任或未安装返回 null。
 *   调用方绑定到 `PluginManager.snapshots(...).value.installed`，保证与插件盘面同源，
 *   不另建一套「哪些插件可用」的判断。
 */
class PluginWebAssets(
    private val fileSystem: PluginFileSystem,
    private val trustedArchive: (String) -> String?,
) {

    /** 一个包最近一次的解包结果；`modified` 变化即失效（覆盖安装后自然重读） */
    private class Snapshot(val modified: Long, val files: Map<String, ByteArray>)

    private val cache = HashMap<String, Snapshot>()

    /**
     * 读取一个资源。
     *
     * 插件未信任、包或条目不存在、读取失败都返回 null，由调用方回 404。
     */
    fun read(pluginId: String, asset: String): ByteArray? {
        val archiveName = trustedArchive(pluginId) ?: return null
        // 包文件名来自盘面，仍过一遍安全校验：它会被拼进 pluginsRoot()
        if (!PluginFileSystem.isSafeEntryName(archiveName)) return null
        val archive = File(fileSystem.pluginsRoot(), archiveName)
        if (!archive.isFile) return null
        val files = snapshotOf(archive) ?: return null
        // 只服务 web/ 下的资源。入口兼容「没有 web 目录、index.html 在包根」的包，
        // 与桌面 protocol.rs 的 serve() 一致；其余不回退，避免泄露 manifest 等包根文件
        return files[PluginFileSystem.WEB_DIR + asset]
            ?: if (asset == "index.html") files["index.html"] else null
    }

    private fun snapshotOf(archive: File): Map<String, ByteArray>? {
        val modified = archive.lastModified()
        synchronized(cache) {
            cache[archive.name]?.let { if (it.modified == modified) return it.files }
        }
        val files = runCatching { readWebEntries(archive) }.getOrNull()
        synchronized(cache) {
            cache[archive.name] = Snapshot(modified, files.orEmpty())
        }
        return files
    }

    /**
     * 把包里所有允许的网页资源读进内存。
     *
     * 不直接用 [PluginFileSystem.readArchive]：它按 `isPackagedEntry` 过滤，而那份
     * 白名单目前比桌面窄（少了 ico/ttf/otf/wasm/map/txt 等），这些文件会被静默丢弃，
     * 表现为「桌面能加载、Android 404」。这里复用同一份路径安全校验与上限常量，
     * 只用与桌面对齐的白名单直读 zip。
     *
     * 条目数与解压体积上限沿用共享常量（防 zip bomb），超限抛 [IOException]。
     */
    private fun readWebEntries(archive: File): Map<String, ByteArray> {
        val result = LinkedHashMap<String, ByteArray>()
        var total = 0L
        var count = 0
        ZipFile(archive).use { zip ->
            val entries = zip.entries()
            while (entries.hasMoreElements()) {
                val entry = entries.nextElement()
                if (entry.isDirectory) continue
                if (++count > PluginFileSystem.MAX_ENTRIES) {
                    throw IOException("插件包条目数超过上限 ${PluginFileSystem.MAX_ENTRIES}")
                }
                val name = entry.name
                if (!PluginFileSystem.isSafeEntryName(name)) continue
                val keep = (name.startsWith(PluginFileSystem.WEB_DIR) &&
                    PluginWebPath.isAllowedAsset(name.removePrefix(PluginFileSystem.WEB_DIR))) ||
                    name == "index.html"
                if (!keep) continue
                val bytes = zip.getInputStream(entry).use { readBounded(it) }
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

    /** 有界读取单个条目：超过单包上限直接失败，不截断 */
    private fun readBounded(input: InputStream): ByteArray {
        val buffer = ByteArrayOutputStream()
        val chunk = ByteArray(16 * 1024)
        var total = 0L
        while (true) {
            val read = input.read(chunk)
            if (read < 0) break
            total += read
            if (total > PluginFileSystem.MAX_UNCOMPRESSED_BYTES) {
                throw IOException(
                    "插件包解压后超过 ${PluginFileSystem.MAX_UNCOMPRESSED_BYTES} 字节上限"
                )
            }
            buffer.write(chunk, 0, read)
        }
        return buffer.toByteArray()
    }
}
