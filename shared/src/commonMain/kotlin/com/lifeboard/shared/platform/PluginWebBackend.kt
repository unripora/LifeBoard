package com.lifeboard.shared.platform

/**
 * 插件网页能力（M7）。
 *
 * ## 与 [PluginWidgetsBackend] 的分工
 *
 * 后者产出宿主可渲染的节点树（M6）；本接口产出**整页 HTML**，交给 iframe
 * 在 `sandbox="allow-scripts"` 下运行，插件因此可以用 SVG/Canvas/CSS 自绘。
 * 同一插件两种形态并存：有 `web/index.html` 走本接口，没有则回落到节点树。
 *
 * ## 网络
 *
 * [fetch] 是唯一出口，按插件 manifest 的 `httpAllowlist` 校验。不提供本地端口，
 * 也不把宿主的 Cookie/凭据透给 iframe——插件要带身份，得在插件自己的会话里
 * （QuickJS 侧 `ctx.http`）完成，再把结果通过数据事件送进页面。
 */
interface PluginWebBackend {

    /**
     * 读取插件的网页入口。
     *
     * @return null 表示没有网页入口（未安装、未信任或包内没有 `web/index.html`），
     *   调用方应回落到节点协议。
     */
    suspend fun page(pluginId: String): PluginWebPage?

    /**
     * 以插件身份发一次网络请求。
     *
     * 白名单、超时、大小上限均由实现负责；所有失败都折成
     * [PluginWebFetchResult.ok] = false，不抛异常——iframe 侧需要一句可展示的话。
     */
    suspend fun fetch(
        pluginId: String,
        request: PluginWebFetchRequest,
        instanceId: String = "",
    ): PluginWebFetchResult
}

/** 一次网页入口读取的结果；[html] 已内联同包资源 */
data class PluginWebPage(
    val entry: String,
    val html: String,
)

/** iframe 转上来的请求；字段与 `http.fetch` 参数一一对应 */
data class PluginWebFetchRequest(
    val url: String,
    val method: String = "GET",
    val headers: Map<String, String> = emptyMap(),
    val body: String? = null,
    val timeoutMs: Long? = null,
)

/** 网络请求结果；语义同 `HttpFetchResultDto` */
data class PluginWebFetchResult(
    val ok: Boolean,
    val status: Int = 0,
    val headers: Map<String, String> = emptyMap(),
    val body: String = "",
    val bodyBase64: String? = null,
    val error: String? = null,
)
