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
     * @param instanceId 账号实例；空串表示默认实例。
     * @param purpose `view` 保持旧行为（manifest/包内页面），`surface` 才允许
     *   调用插件运行时钩子并按具体地址返回。
     * @param budgetMs 运行时解析预算（毫秒），仅 `surface` 使用。
     * @param route 入口带来的站内位置（来自节点 `launchRoute`）；空串表示直接进首页。
     *   非空时由插件 `webPage(route)` 拼进返回地址，宿主不自己拼。
     * @return null 表示没有网页入口（未安装、未信任或包内没有 `web/index.html`），
     *   调用方应回落到节点协议。
     */
    suspend fun page(
        pluginId: String,
        instanceId: String = "",
        purpose: String = "view",
        budgetMs: Long = 0,
        route: String = "",
    ): PluginWebPage?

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

/** 一次网页入口读取的结果；包内页面的 [html] 已内联同包资源 */
data class PluginWebPage(
    val entry: String,
    val html: String,
    /**
     * 非空表示页面是外部网址（manifest `web.external` 或 surface 运行时钩子）：
     * 由宿主 iframe 直接加载，不挂 sandbox、没有桥。
     */
    val external: String? = null,
    /** 包内容摘要：解析快照与 skin 授权绑定使用 */
    val packageFingerprint: String? = null,
    /** skin 声明摘要（M3 起使用） */
    val skinDeclarationDigest: String? = null,
    /** manifest `surface.effects` 的 JSON 文本（M8）；未声明为 null */
    val surfaceEffects: String? = null,
    /** manifest `surface.chrome` 的 JSON 文本（M8）；未声明为 null */
    val surfaceChrome: String? = null,
    /**
     * manifest `httpAllowlist`：核心复验 surface 外部地址时使用的声明。
     *
     * 只允许插件打开自己在 manifest 里声明过的公网域名；未声明为空，
     * 此时公网地址仍按原有规则拒绝。
     */
    val httpAllowlist: List<String> = emptyList(),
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
