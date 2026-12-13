package com.lifeboard.app.web

import com.lifeboard.shared.plugin.fs.AndroidPluginFileSystem
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * `lbplugin.localhost` 的路径解析、白名单与包内读取。
 *
 * 覆盖两类风险：路径穿越/越权读取（必须拒绝），以及「桌面能加载、Android 404」的
 * 白名单/路径映射偏差。
 */
class PluginWebAssetsTest {

    @get:Rule val temp = TemporaryFolder()

    private val fileSystem by lazy { AndroidPluginFileSystem(temp.root) }

    private fun writeArchive(name: String, entries: Map<String, String>) {
        val dir = File(temp.root, "js-plugins").apply { mkdirs() }
        ZipOutputStream(File(dir, name).outputStream()).use { zip ->
            entries.forEach { (path, text) ->
                zip.putNextEntry(ZipEntry(path))
                zip.write(text.toByteArray(Charsets.UTF_8))
                zip.closeEntry()
            }
        }
    }

    private fun assets() = PluginWebAssets(fileSystem) { pluginId ->
        if (pluginId == "demo") "demo.jsplugin" else null
    }

    private fun demoPackage() = writeArchive(
        "demo.jsplugin",
        mapOf(
            "web/index.html" to "<!doctype html><title>demo</title>",
            "web/app.js" to "console.log(1)",
            "web/app.css" to "body{color:red}",
            "web/assets/chunk.js" to "export const x = 1",
            "web/font.woff2" to "woff2-bytes",
            "web/data.json" to "{\"ok\":true}",
            "web/evil.exe" to "should-not-be-served",
            "manifest.json" to "{\"id\":\"demo\"}",
            "main.js" to "plugin main script",
        ),
    )

    // ───────── 路径解析 ─────────

    @Test
    fun 四种入口路径解析结果() {
        // /<pluginId>/ → 默认入口
        assertEquals(
            PluginWebPath.Target("demo", "index.html"),
            PluginWebPath.parse("/demo/"),
        )
        // /<pluginId>/index.html 原样
        assertEquals(
            PluginWebPath.Target("demo", "index.html"),
            PluginWebPath.parse("/demo/index.html"),
        )
        // 子资源
        assertEquals(
            PluginWebPath.Target("demo", "app.js"),
            PluginWebPath.parse("/demo/app.js"),
        )
        assertEquals(
            PluginWebPath.Target("demo", "app.css"),
            PluginWebPath.parse("/demo/app.css"),
        )
        // 嵌套目录也是包内相对路径
        assertEquals(
            PluginWebPath.Target("demo", "assets/chunk.js"),
            PluginWebPath.parse("/demo/assets/chunk.js"),
        )
    }

    @Test
    fun 非法路径被拒绝() {
        assertNull(PluginWebPath.parse("/"))
        assertNull(PluginWebPath.parse(""))
        // 缺少 pluginId 段
        assertNull(PluginWebPath.parse("//index.html"))
        assertNull(PluginWebPath.parse("/demo"))
        // 路径穿越
        assertNull(PluginWebPath.parse("/demo/../main.js"))
        assertNull(PluginWebPath.parse("/../secret.js"))
        assertNull(PluginWebPath.parse("/demo/assets/../../manifest.json"))
        // 绝对路径与盘符
        assertNull(PluginWebPath.parse("/demo//etc/passwd"))
        assertNull(PluginWebPath.parse("/demo/C:evil.js"))
        // 白名单外的扩展名
        assertNull(PluginWebPath.parse("/demo/app.exe"))
        assertNull(PluginWebPath.parse("/demo/noext"))
    }

    @Test
    fun 扩展名白名单与桌面一致() {
        listOf(
            "index.html", "a.htm", "app.js", "app.mjs", "app.css", "data.json", "x.map",
            "logo.svg", "a.png", "a.jpg", "a.jpeg", "a.gif", "a.webp", "a.avif", "favicon.ico",
            "f.woff", "f.woff2", "f.ttf", "f.otf", "m.wasm", "note.txt",
            "a.mp3", "a.wav", "a.ogg", "a.oga", "a.m4a", "a.webm", "a.mp4",
        ).forEach { assertTrue(it, PluginWebPath.isAllowedAsset(it)) }
        listOf("app.exe", "a.dll", "a.so", "noext", "dir/").forEach {
            assertFalse(it, PluginWebPath.isAllowedAsset(it))
        }
    }

    @Test
    fun MIME与编码() {
        assertEquals("text/html", PluginWebPath.bareMime("index.html"))
        assertEquals("utf-8", PluginWebPath.charset("index.html"))
        assertEquals("text/javascript", PluginWebPath.bareMime("app.js"))
        assertEquals("utf-8", PluginWebPath.charset("app.js"))
        assertEquals("text/css", PluginWebPath.bareMime("app.css"))
        assertEquals("utf-8", PluginWebPath.charset("app.css"))
        assertEquals("application/json", PluginWebPath.bareMime("data.json"))
        assertEquals("image/svg+xml", PluginWebPath.bareMime("logo.svg"))
        assertEquals("image/png", PluginWebPath.bareMime("a.png"))
        assertEquals("font/woff2", PluginWebPath.bareMime("f.woff2"))
        // 二进制资源不给编码，否则会被按文本解码
        assertNull(PluginWebPath.charset("f.woff2"))
        assertNull(PluginWebPath.charset("a.png"))
    }

    // ───────── 包内读取 ─────────

    @Test
    fun 从web目录读取静态资源() {
        demoPackage()
        val assets = assets()
        assertArrayEquals(
            "<!doctype html><title>demo</title>".toByteArray(Charsets.UTF_8),
            assets.read("demo", "index.html"),
        )
        assertArrayEquals(
            "console.log(1)".toByteArray(Charsets.UTF_8),
            assets.read("demo", "app.js"),
        )
        assertArrayEquals(
            "export const x = 1".toByteArray(Charsets.UTF_8),
            assets.read("demo", "assets/chunk.js"),
        )
        assertArrayEquals(
            "woff2-bytes".toByteArray(Charsets.UTF_8),
            assets.read("demo", "font.woff2"),
        )
    }

    @Test
    fun 不暴露web目录之外的文件() {
        demoPackage()
        val assets = assets()
        // manifest 与包根脚本都不在 web/ 下：即使扩展名在白名单内也不能给
        assertNull(assets.read("demo", "manifest.json"))
        assertNull(assets.read("demo", "main.js"))
        // 白名单外的条目在解包时就已丢弃
        assertNull(assets.read("demo", "evil.exe"))
        // 路径穿越
        assertNull(assets.read("demo", "../main.js"))
        assertNull(assets.read("demo", "../../manifest.json"))
    }

    @Test
    fun 未信任插件不提供资源() {
        demoPackage()
        // 只有 demo 被信任；其它 pluginId 一律 404
        assertNull(assets().read("other", "index.html"))
    }

    @Test
    fun 包根index_html作为入口兜底() {
        // 「没有 web 目录、index.html 在包根」的包，与桌面 serve() 的兼容分支一致
        writeArchive(
            "flat.jsplugin",
            mapOf("index.html" to "<h1>flat</h1>", "manifest.json" to "{}"),
        )
        val assets = PluginWebAssets(fileSystem) { if (it == "flat") "flat.jsplugin" else null }
        assertArrayEquals("<h1>flat</h1>".toByteArray(Charsets.UTF_8), assets.read("flat", "index.html"))
        assertNull(assets.read("flat", "manifest.json"))
    }

    @Test
    fun 包不存在时返回null() {
        val assets = assets()
        assertNull(assets.read("demo", "index.html"))
        // 包名不在盘面里（trustedArchive 返回了未经校验的名字）也不得越界
        val unsafe = PluginWebAssets(fileSystem) { "../demo.jsplugin" }
        assertNull(unsafe.read("demo", "index.html"))
    }

    // ───────── 运行时引导（/__lb/runtime.js 与 HTML 注入） ─────────

    /** assets 里的运行时代码；单测工作目录是模块目录，兼容从仓库根跑的情况 */
    private fun runtimeSourceFile(): File {
        val candidates = listOf(
            File("src/main/assets/plugin-runtime.js"),
            File("app/src/main/assets/plugin-runtime.js"),
        )
        return candidates.firstOrNull { it.isFile }
            ?: error("找不到 plugin-runtime.js，候选：${candidates.map { it.absolutePath }}")
    }

    @Test
    fun 运行时脚本非空且含lifeboard() {
        val raw = runtimeSourceFile().readText(Charsets.UTF_8)
        assertTrue(raw.contains("lifeboard"))
        // 占位符保持原样，替换发生在 prepare，与桌面 runtime_script() 一致
        assertTrue(raw.contains("__LB_TIMEOUT__"))

        val prepared = PluginRuntime.prepare(raw)
        assertFalse(prepared.contains("__LB_TIMEOUT__"))
        assertTrue(prepared.contains(PluginRuntime.TIMEOUT_MS.toString()))
    }

    @Test
    fun 运行时路径与文档判定() {
        assertTrue(PluginRuntime.isRuntimePath("/__lb/runtime.js"))
        assertTrue(PluginRuntime.isRuntimePath("__lb/runtime.js"))
        assertFalse(PluginRuntime.isRuntimePath("/demo/__lb/runtime.js"))
        assertFalse(PluginRuntime.isRuntimePath(null))

        assertTrue(PluginRuntime.isDocument("index.html"))
        assertTrue(PluginRuntime.isDocument("a.HTM"))
        assertFalse(PluginRuntime.isDocument("app.js"))
    }

    @Test
    fun 引导脚本注入在head之后() {
        val html = "<!doctype html><html><head><title>demo</title></head><body></body></html>"
        val out = PluginRuntime.inject(html, "demo")
        assertEquals(
            "<!doctype html><html><head>${scriptTag("demo")}<title>demo</title></head><body></body></html>",
            out,
        )
    }

    @Test
    fun 引导脚本注入在html之后() {
        // 没有 <head 时落到 <html ...> 之后
        val html = "<!doctype html><html lang=\"zh\"><body>x</body></html>"
        val out = PluginRuntime.inject(html, "demo")
        assertEquals(
            "<!doctype html><html lang=\"zh\">${scriptTag("demo")}<body>x</body></html>",
            out,
        )
    }

    @Test
    fun 引导脚本注入在最前面() {
        // 既没有 head 也没有 html：放在文档最前面
        val out = PluginRuntime.inject("<div>hi</div>", "demo")
        assertEquals("${scriptTag("demo")}<div>hi</div>", out)
    }

    @Test
    fun 注入标签携带pluginId并转义() {
        val out = PluginRuntime.inject("<html><head></head></html>", "mi.health")
        assertTrue(out.contains("data-p=\"mi.health\""))
        assertTrue(out.contains("src=\"/__lb/runtime.js\""))
        // 属性值转义，与桌面 escape_attr 一致：插件 id 里不可能出现的字符也不会破坏标签
        val escaped = PluginRuntime.inject("<head></head>", "a\"b<c")
        assertTrue(escaped.contains("data-p=\"a&quot;b&lt;c\""))
    }

    private fun scriptTag(pluginId: String) =
        "<script src=\"/__lb/runtime.js\" data-p=\"$pluginId\"></script>"
}
