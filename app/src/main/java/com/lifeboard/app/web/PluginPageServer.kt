package com.lifeboard.app.web

import android.webkit.WebResourceResponse
import kotlinx.serialization.json.JsonElement

/**
 * 包内页（`http://lbplugin.localhost/<pluginId>/...`）的进程级服务。
 *
 * WebShellActivity 与独立站点容器是两个 Activity，但包内页的读取规则只能有一份：
 * 路径解析、扩展名白名单、MIME、引导脚本注入都在 [PluginWebPath] / [PluginRuntime]，
 * 这里只负责把「资源服务」与「脚本来源」挂到进程级，供两处共用。
 *
 * 由 WebShellActivity 创建时挂上、销毁时清空；未挂上时一律返回 404，
 * 不会出现「容器能读、主界面不能读」的分叉。
 */
object PluginPageRuntime {

    /** 插件包 `web/` 资源读取；绑定主界面的盘面与服务实例 */
    @Volatile
    var assets: PluginWebAssets? = null

    /** 引导脚本（`plugin-runtime.js`，超时占位符已替换）；读不到时为 null */
    @Volatile
    var runtimeScript: String? = null

    /**
     * 宿主事件 → 容器页面（阶段 3.4）。
     *
     * 独立容器加载包内页时没有 iframe 的 postMessage 通道，宿主事件改走这里；
     * 由容器挂上、销毁时清空。主界面仍走自己的 evaluateJavascript。
     */
    @Volatile
    var eventSink: ((String, JsonElement?) -> Unit)? = null

    /**
     * 媒体调用出口（阶段 5）：包内页的 `media.*` 转给主界面的 Media3 控制器。
     *
     * 由 WebShellActivity 挂上、销毁时清空；容器负责把 `media.play` 等映射成
     * `media.native.*` 并注入身份。为 null 时容器返回「当前平台不支持媒体」。
     */
    @Volatile
    var mediaCall: ((String, kotlinx.serialization.json.JsonObject?, (String) -> Unit) -> Unit)? = null
}

object PluginPageServer {

    /** 请求路径是否属于包内页协议（含引导脚本） */
    fun isPluginRequest(path: String?): Boolean = path != null && path.startsWith("/")

    /**
     * 按路径回包；规则与 WebShellActivity 原实现、桌面 `protocol.rs` 一致。
     * 任何异常都收敛成 404，不把内部错误暴露给页面。
     */
    fun serve(path: String?): WebResourceResponse {
        // 引导脚本与插件无关，所有插件共用同一份（解析 pluginId 之前处理）
        if (PluginRuntime.isRuntimePath(path)) {
            val script = PluginPageRuntime.runtimeScript ?: return notFound(path.orEmpty())
            return WebResourceResponse(
                "text/javascript",
                "utf-8",
                200,
                "OK",
                headers(),
                script.toByteArray(Charsets.UTF_8).inputStream(),
            )
        }
        val target = path?.let(PluginWebPath::parse) ?: return notFound(path.orEmpty())
        val raw = PluginPageRuntime.assets?.read(target.pluginId, target.asset)
            ?: return notFound(path)
        // 文档要注入引导脚本：页面由 WebView 直接请求，宿主拿不到字符串，
        // 注入只能在这一层做——与桌面 serve() 的分工一致
        val runtime = PluginPageRuntime.runtimeScript
        val bytes = if (PluginRuntime.isDocument(target.asset) && runtime != null) {
            val html = String(raw, Charsets.UTF_8)
            PluginRuntime.inject(html, target.pluginId).toByteArray(Charsets.UTF_8)
        } else {
            raw
        }
        return WebResourceResponse(
            PluginWebPath.bareMime(target.asset),
            PluginWebPath.charset(target.asset),
            200,
            "OK",
            headers(),
            bytes.inputStream(),
        )
    }

    /** 解析包内页路径中的插件 id；非法或非文档返回 null */
    fun pluginIdOf(path: String?): String? = path?.let(PluginWebPath::parse)?.pluginId

    private fun headers(): Map<String, String> = mapOf(
        "Cache-Control" to "no-store",
        "Access-Control-Allow-Origin" to "*",
        "Cross-Origin-Resource-Policy" to "cross-origin",
    )

    private fun notFound(path: String): WebResourceResponse = WebResourceResponse(
        "text/plain",
        "utf-8",
        404,
        "Not Found",
        emptyMap(),
        "Not Found: $path".byteInputStream(),
    )
}
