package com.lifeboard.shared.plugin.web

import com.lifeboard.shared.platform.PluginHost
import com.lifeboard.shared.platform.PluginSummary
import com.lifeboard.shared.platform.PluginWebBackend
import com.lifeboard.shared.platform.PluginWebFetchRequest
import com.lifeboard.shared.platform.PluginWebFetchResult
import com.lifeboard.shared.platform.PluginWebPage
import com.lifeboard.shared.plugin.fs.PluginFileSystem
import com.lifeboard.shared.plugin.js.JsPluginManifest
import com.lifeboard.shared.plugin.js.JsSurfaceChrome
import com.lifeboard.shared.plugin.js.JsSurfaceEffects
import com.lifeboard.shared.plugin.session.OriginSessionStore
import com.lifeboard.shared.plugin.session.WebChallengeProvider
import com.lifeboard.shared.proxy.ProxyFetchBackend
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * 插件网页入口与代理网络的 JVM 实现（M7）。
 *
 * ## 页面
 *
 * 包内 `web/index.html` 是唯一入口。为了让它能在 `sandbox="allow-scripts"`
 * 的 iframe（不透明 origin）里跑，宿主把同包的相对 css/js/图片**内联**进 HTML：
 * 沙箱里的页面没有宿主 origin，既不能读自定义 scheme，也不能按相对路径请求资源。
 * 内联后整页就是一份自包含文档，前端只需再注入引导脚本。
 *
 * 只处理标准写法（`<link rel="stylesheet" href>`、`<script src>`、`<img src>`）。
 * 不支持的写法表现为资源缺失，不会静默改变语义；体积上限 1.5 MB，超限报错而不是截断。
 *
 * ## 网络
 *
 * 唯一出口是 [fetch]：先校验 manifest 的 `httpAllowlist`，再以插件自己的
 * CookieJar 发请求。不把宿主凭据透给插件，也不开本地端口（那是 M7b）。
 */
class SharedPluginWebBackend(
    private val plugins: PluginHost,
    private val fileSystem: PluginFileSystem,
    private val client: OkHttpClient = defaultClient(),
    /**
     * 用户在插件详情页覆盖的白名单（M7b）；null 表示沿用 manifest。
     *
     * 做成 provider 而不是直接持有 store：`http.fetch` 与本地代理端口必须
     * 用同一份生效白名单，但不应该把持久化细节渗进这一层。
     */
    private val allowlistOverride: (String) -> List<String>? = { null },
    /**
     * surface 运行时钩子（插件 `webPage(options)`）。
     *
     * 做成 provider 而不是直接依赖 PluginInvoker：网页后端只关心「拿到一个地址」，
     * 不应该把运行时加载细节渗进来。null 表示当前端没有接入运行时钩子。
     */
    private val webPageHook: (suspend (pluginId: String, instanceId: String, budgetMs: Long, route: String) -> String?)? = null,
    /**
     * 按 origin 保存的 Cloudflare clearance 会话。
     *
     * 与 JS 侧 `ctx.http` 共用同一份语义：命中的 origin 直接补齐 Cookie/UA，
     * 过盾成功后落库并重试一次。装配方应传进程级单例，避免每个插件各过一遍盾。
     */
    private val originSessions: OriginSessionStore = OriginSessionStore("web"),
    /**
     * 平台侧过盾实现。为 null 表示当前端不支持主动过盾：命中挑战时原样返回 403，
     * 不重试，与 [com.lifeboard.shared.plugin.js.JsHttpBridge] 的降级行为一致。
     */
    private val challengeProvider: WebChallengeProvider? = null,
) : PluginWebBackend, ProxyFetchBackend {

    /** 每个插件一份派生 client 与独立 CookieJar，复用基 client 的连接池与线程池 */
    private val pluginClients = ConcurrentHashMap<String, OkHttpClient>()

    override suspend fun page(
        pluginId: String,
        instanceId: String,
        purpose: String,
        budgetMs: Long,
        route: String,
    ): PluginWebPage? {
        val summary = summaryOf(pluginId) ?: return null
        val fingerprint = summary.signatureHashes.firstOrNull()
        val isSurface = purpose == "surface"
        // 皮肤声明摘要是解析快照的一部分（M3）：hook 路径同样需要，
        // 否则核心登记快照时拿不到 digest，Android 侧永远无法授权注入。
        val manifest = manifestOf(summary.archiveName)
        val skinDigest = manifest?.surfaceSkin?.digest
        val effectsJson = surfaceEffectsJson(manifest?.surfaceEffects)
        val chromeJson = surfaceChromeJson(manifest?.surfaceChrome)

        if (isSurface && webPageHook != null) {
            // 宿主硬截止：冷启动、排队与钩子执行都算在内。超时只丢弃结果并回退，
            // 不承诺能立刻终止 JS 续体——这一点在计划里已列为已知缺口。
            val deadline = if (budgetMs > 0) budgetMs else SURFACE_BUDGET_MS
            val raw = withTimeoutOrNull(deadline) {
                runCatching { webPageHook(pluginId, instanceId, deadline, route) }.getOrNull()
            }
            val external = raw?.let { PluginWebUrl.validate(it, manifest?.httpAllowlist.orEmpty()) }
            if (external != null) {
                return PluginWebPage(
                    entry = "",
                    html = "",
                    external = external,
                    packageFingerprint = fingerprint,
                    skinDeclarationDigest = skinDigest,
                    surfaceEffects = effectsJson,
                    surfaceChrome = chromeJson,
                    httpAllowlist = manifest?.httpAllowlist.orEmpty(),
                )
            }
        }

        // manifest 外部网址优先：它不在插件包里，由 iframe 直接加载（不挂 sandbox）。
        if (manifest?.webExternal != null) {
            return PluginWebPage(
                entry = "",
                html = "",
                external = manifest.webExternal,
                packageFingerprint = fingerprint,
                skinDeclarationDigest = skinDigest,
                surfaceEffects = effectsJson,
                surfaceChrome = chromeJson,
                httpAllowlist = manifest.httpAllowlist,
            )
        }

        val files = withContext(Dispatchers.IO) {
            runCatching { fileSystem.readArchive(summary.archiveName) }.getOrNull()
        } ?: return null
        val entry = WEB_ENTRY
        val source = files[entry]?.toString(Charsets.UTF_8) ?: return null
        val html = withContext(Dispatchers.IO) { inlineAssets(source, files) }
        val bytes = html.toByteArray(Charsets.UTF_8).size
        if (bytes > MAX_PAGE_BYTES) {
            throw IllegalStateException(
                "插件页面内联后 ${bytes / 1024} KB，超过 ${MAX_PAGE_BYTES / 1024} KB 上限",
            )
        }
        return PluginWebPage(
            entry = entry,
            html = html,
            packageFingerprint = fingerprint,
            surfaceEffects = effectsJson,
            surfaceChrome = chromeJson,
            httpAllowlist = manifest?.httpAllowlist.orEmpty(),
        )
    }

    /**
     * 读取已安装插件的皮肤资源（M3）。
     *
     * 调用方（Android 壳）先向核心确认快照/信任/授权，再用这里返回的
     * [SurfaceSkinAssets.digest] 复核，最后把脚本与样式交给 document-start 注入。
     * 声明或资源缺失时返回 null：宁可当作没有皮肤，也不注入半份内容。
     */
    suspend fun surfaceSkin(pluginId: String): SurfaceSkinAssets? {
        val summary = summaryOf(pluginId) ?: return null
        val files = withContext(Dispatchers.IO) {
            runCatching { fileSystem.readArchive(summary.archiveName) }.getOrNull()
        } ?: return null
        val manifest = files[JsPluginManifest.MANIFEST_NAME]
            ?.let { JsPluginManifest.parse(it.toString(Charsets.UTF_8)) }
            ?: return null
        val skin = manifest.surfaceSkin ?: return null
        val script = skin.script?.let { path ->
            files[path]?.toString(Charsets.UTF_8) ?: return null
        }
        val style = skin.style?.let { path ->
            files[path]?.toString(Charsets.UTF_8) ?: return null
        }
        return SurfaceSkinAssets(skin.digest, script, style)
    }

    override suspend fun fetch(
        pluginId: String,
        request: PluginWebFetchRequest,
        instanceId: String,
    ): PluginWebFetchResult {
        val url = request.url.trim().toHttpUrlOrNull()
            ?: return failure("url 不合法：${request.url.take(120)}")
        if (url.scheme != "http" && url.scheme != "https") {
            return failure("只支持 http/https，当前为 ${url.scheme}")
        }

        val manifestAllowlist = withContext(Dispatchers.IO) { manifestAllowlist(pluginId) }
            ?: return failure("插件未安装或 manifest 不可读")
        val allowlist = allowlistOverride(pluginId) ?: manifestAllowlist
        if (allowlist.isEmpty()) {
            return failure("插件未在 manifest 声明网络白名单（httpAllowlist）")
        }
        if (!isHostAllowed(url.host, allowlist)) {
            return failure("域名不在白名单：${url.host}")
        }

        return withContext(Dispatchers.IO) {
            execute(scopeKey(pluginId, instanceId), url, request, allowlist)
        }
    }

    /** Cookie 会话按 (插件, 实例) 隔离：两个账号不能共用登录态 */
    private fun scopeKey(pluginId: String, instanceId: String): String =
        if (instanceId.isEmpty()) pluginId else "$pluginId#$instanceId"

    /**
     * 丢弃某插件的网络会话：CookieJar 与派生 client。
     *
     * 在「清除插件全部数据」时调用（卸载且清数据、详情页清数据），
     * 与 [PluginHost.clearPluginData] 的约定一致：登录态属于插件数据，
     * 清完之后不能还带着旧 Cookie 访问站点。
     */
    fun clearPlugin(pluginId: String) {
        // 在途请求只能写回它所属的旧 jar，不能按 pluginId 重新建立已经清除的会话。
        // 连接池/线程池由所有派生 client 共用，不能在清单个插件时全局关闭。
        pluginClients.keys.removeIf { it == pluginId || it.startsWith("$pluginId#") }
    }

    // ───────── 页面 ─────────

    /** 冷启动时盘面可能还没就绪；等 3 秒，不为了打开一张卡触发全量重扫 */
    private suspend fun summaryOf(pluginId: String): PluginSummary? {
        val snapshot = withTimeoutOrNull(3_000) { plugins.snapshots().first { it.ready } }
            ?: return null
        return snapshot.installed.firstOrNull { it.pluginId == pluginId && it.trusted }
    }

    private suspend fun archiveNameOf(pluginId: String): String? =
        summaryOf(pluginId)?.archiveName

    /** 读 manifest；失败返回 null（与「没有 manifest」同样按不可用处理） */
    private suspend fun manifestOf(archiveName: String): JsPluginManifest? {
        val bytes = runCatching { fileSystem.readArchive(archiveName) }.getOrNull()
            ?.get(JsPluginManifest.MANIFEST_NAME)
            ?: return null
        return JsPluginManifest.parse(bytes.toString(Charsets.UTF_8))
    }

    /**
     * 把已校验的 `surface.effects` 转成下发给前端的 JSON 文本。
     *
     * 值在 manifest 解析时已校验过（整数范围、`#RRGGBB`），这里只做拼装，
     * 不走序列化库：字段少，且 `accent` 不可能含需要转义的字符。
     */
    private fun surfaceEffectsJson(effects: JsSurfaceEffects?): String? {
        effects ?: return null
        val parts = mutableListOf<String>()
        effects.blur?.let { parts += "\"blur\":$it" }
        effects.radius?.let { parts += "\"radius\":$it" }
        effects.accent?.let { parts += "\"accent\":\"$it\"" }
        return if (parts.isEmpty()) null else parts.joinToString(",", "{", "}")
    }

    /** 同 [surfaceEffectsJson]；取值来自固定集合，无需转义 */
    private fun surfaceChromeJson(chrome: JsSurfaceChrome?): String? {
        chrome ?: return null
        val parts = mutableListOf<String>()
        chrome.collapse?.let { parts += "\"collapse\":\"$it\"" }
        chrome.close?.let { parts += "\"close\":\"$it\"" }
        return if (parts.isEmpty()) null else parts.joinToString(",", "{", "}")
    }

    /**
     * 把相对资源内联进 HTML。
     *
     * 只认相对路径：外链、`data:`、以 `/` 开头的绝对路径原样保留——
     * 沙箱里它们要么可用（外链），要么本来就取不到（绝对路径），宿主不猜。
     */
    internal fun inlineAssets(html: String, files: Map<String, ByteArray>): String {
        var out = html

        out = LINK_TAG.replace(out) { match ->
            val tag = match.value
            val rel = firstGroup(ATTR_REL, tag)?.lowercase().orEmpty()
            if (!rel.contains("stylesheet")) return@replace tag
            val href = firstGroup(ATTR_HREF, tag) ?: return@replace tag
            val path = localPath(href) ?: return@replace tag
            val text = files[path]?.toString(Charsets.UTF_8) ?: return@replace tag
            "<style>\n$text\n</style>"
        }

        out = SCRIPT_TAG.replace(out) { match ->
            val tag = match.value
            val src = match.groupValues[1].ifBlank { match.groupValues[2] }
            val path = localPath(src) ?: return@replace tag
            val text = files[path]?.toString(Charsets.UTF_8) ?: return@replace tag
            // 内联脚本不能保留 type="module" 的相对导入语义，但单文件脚本不受影响
            "<script>\n$text\n</script>"
        }

        out = IMG_TAG.replace(out) { match ->
            val tag = match.value
            val src = firstGroup(ATTR_SRC, tag) ?: return@replace tag
            val path = localPath(src) ?: return@replace tag
            val bytes = files[path] ?: return@replace tag
            val mime = mimeOf(path) ?: return@replace tag
            val dataUri = "data:$mime;base64,${Base64.getEncoder().encodeToString(bytes)}"
            ATTR_SRC.replace(tag) { attr ->
                val quote = if (attr.value.contains('"')) "\"" else "'"
                attr.value.substringBefore('=') + "=$quote$dataUri$quote"
            }
        }

        return out
    }

    private fun localPath(ref: String): String? {
        val value = ref.trim()
        if (value.isEmpty()) return null
        if (value.startsWith("http://") || value.startsWith("https://")) return null
        if (value.startsWith("//") || value.startsWith("data:") || value.startsWith("/")) return null
        if (value.contains("..")) return null
        val clean = value.removePrefix("./")
        return "web/$clean"
    }

    private fun mimeOf(path: String): String? = when (path.substringAfterLast('.', "").lowercase()) {
        "css" -> "text/css"
        "js", "mjs" -> "text/javascript"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "gif" -> "image/gif"
        "webp" -> "image/webp"
        "woff" -> "font/woff"
        "woff2" -> "font/woff2"
        else -> null
    }

    // ───────── 网络 ─────────

    /** manifest 声明的白名单；null 表示插件未安装或 manifest 不可读 */
    override suspend fun manifestAllowlist(pluginId: String): List<String>? {
        val archive = archiveNameOf(pluginId) ?: return null
        return manifestOf(archive)?.httpAllowlist
    }

    /** 生效白名单：覆盖值优先，其次 manifest；与本地代理端口共用同一判定 */
    override suspend fun effectiveAllowlist(pluginId: String): List<String>? =
        allowlistOverride(pluginId) ?: manifestAllowlist(pluginId)

    private suspend fun execute(
        scopeKey: String,
        url: HttpUrl,
        request: PluginWebFetchRequest,
        allowlist: List<String>,
    ): PluginWebFetchResult {
        val method = request.method.trim().uppercase().ifBlank { "GET" }
        val mediaType = request.headers.entries
            .firstOrNull { it.key.equals("content-type", ignoreCase = true) }
            ?.value
            ?.toMediaTypeOrNull()
            ?: "application/json; charset=utf-8".toMediaTypeOrNull()

        val body = when {
            method == "GET" || method == "HEAD" -> null
            request.body == null -> "".toRequestBody(mediaType)
            else -> request.body.toRequestBody(mediaType)
        }

        val builder = Request.Builder().url(url)
        var hasCookie = false
        var hasUserAgent = false
        request.headers.forEach { (key, value) ->
            val lower = key.lowercase()
            if (lower == "cookie") hasCookie = true
            if (lower == "user-agent") hasUserAgent = true
            // 身份与连接级头由宿主掌握，插件不能覆盖
            if (lower in FORBIDDEN_HEADERS) return@forEach
            runCatching { builder.addHeader(key, value) }
        }
        // 补齐该 origin 上已拿到的 clearance，与 JS 侧 `ctx.http` 行为一致：
        // Cookie 属于 FORBIDDEN_HEADERS，插件本就不能显式设置，这里基本总是宿主注入；
        // UA 只在插件未显式设置时补，显式值优先。挑战重试也复用这两项。
        val origin = originSessions.originOf(url.toString())
        if (origin != null) {
            originSessions.get(origin)?.let { cached ->
                if (!hasCookie && cached.cookie.isNotBlank()) {
                    builder.header("Cookie", cached.cookie)
                }
                if (!hasUserAgent && cached.userAgent.isNotBlank()) {
                    builder.header("User-Agent", cached.userAgent)
                }
            }
        }
        runCatching { builder.method(method, body) }
            .getOrElse { return failure("请求方法不合法：$method") }

        val timeoutMs = (request.timeoutMs ?: DEFAULT_TIMEOUT_MS)
            .coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
        val effective = clientFor(scopeKey).newBuilder()
            .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            // 白名单只校验首个 URL 不够：允许的站点回一个 302 指向内网地址，
            // OkHttp 会自动跟过去（SSRF）。保留自动跟随（插件依赖登录跳转），
            // 但每一跳发出前都按同一份白名单再判一次，不命中直接中止整次请求
            .addNetworkInterceptor(redirectGuard(allowlist))
            .build()

        val firstRequest = builder.build()
        val response = runCatching { effective.newCall(firstRequest).execute() }
            .getOrElse { return failure(it.message ?: "网络请求失败") }

        // Cloudflare 挑战：平台支持过盾时，过一次盾并用新会话重试一次
        if (origin != null && challengeProvider != null) {
            // peekBody 只预览不消费，避免为了判定特征把大响应整个读进内存
            val prefix = runCatching { response.peekBody(CHALLENGE_PEEK_BYTES).string() }
                .getOrDefault("")
            if (CloudflareChallenge.isChallenge(response.code, response.header("cf-mitigated"), prefix)) {
                return resolveChallenge(effective, firstRequest, origin, response)
            }
        }
        return response.use(::toResult)
    }

    /**
     * 命中 Cloudflare 挑战：读掉并关闭原响应，过一次盾后用新 Cookie/UA 重试一次。
     *
     * 「只重试一次」由结构保证：这里直接返回重试结果，不再回到挑战判定。
     * 过盾失败（用户取消 / 平台失败）时交出原始 403 响应体，并附
     * [CHALLENGE_FAILED_MARKER] 供调用方识别，不抛异常吞掉。
     */
    private suspend fun resolveChallenge(
        client: OkHttpClient,
        request: Request,
        origin: String,
        response: Response,
    ): PluginWebFetchResult {
        val status = response.code
        val textual = isTextual(response.body?.contentType()?.toString())
        val headers = response.headers.names()
            .associate { it.lowercase() to response.headers.get(it).orEmpty() }
        // 先把挑战页读出来并关闭响应：连接随即释放，不用等过盾结束
        val bytes = response.use { readBounded(it) }
            ?: return failure("响应体超过 ${MAX_BODY_BYTES / 1024} KB")

        val currentUa = request.header("User-Agent")
        val session = runCatching { challengeProvider?.ensureSession(origin, currentUa) }.getOrNull()
            ?: return resultOf(status, textual, bytes, headers, CHALLENGE_FAILED_MARKER)

        // 落库，后续同 origin 请求（含 iframe 其它调用）自动复用这两项
        originSessions.put(origin, session.cookie, session.userAgent)
        val retried = request.newBuilder()
            .header("Cookie", session.cookie)
            .header("User-Agent", session.userAgent)
            .build()
        return runCatching { client.newCall(retried).execute().use(::toResult) }
            .getOrElse { failure(it.message ?: "网络请求失败") }
    }

    private fun clientFor(scopeKey: String): OkHttpClient =
        pluginClients.computeIfAbsent(scopeKey) {
            client.newBuilder().cookieJar(newCookieJar()).build()
        }

    private fun newCookieJar(): CookieJar = object : CookieJar {
        // 登录态归这一代 client 所有。清数据后新 client 使用新 jar，旧响应无法污染它。
        private val cookies = mutableListOf<Cookie>()

        override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
            synchronized(this.cookies) {
                val now = System.currentTimeMillis()
                this.cookies.removeAll { it.expiresAt < now }
                cookies.forEach { cookie ->
                    this.cookies.removeAll {
                        it.name == cookie.name && it.domain == cookie.domain && it.path == cookie.path
                    }
                    this.cookies += cookie
                }
            }
        }

        override fun loadForRequest(url: HttpUrl): List<Cookie> = synchronized(cookies) {
            val now = System.currentTimeMillis()
            cookies.filter { it.expiresAt >= now && it.matches(url) }
        }
    }

    private fun toResult(response: Response): PluginWebFetchResult {
        val bytes = readBounded(response) ?: return failure("响应体超过 ${MAX_BODY_BYTES / 1024} KB")
        val textual = isTextual(response.body?.contentType()?.toString())
        val headers = response.headers.names().associate { it.lowercase() to response.headers.get(it).orEmpty() }
        return resultOf(response.code, textual, bytes, headers, null)
    }

    /** 由状态码 + 已读出的响应体构造结果；过盾失败时复用同一份构造逻辑附错误标记 */
    private fun resultOf(
        status: Int,
        textual: Boolean,
        bytes: ByteArray,
        headers: Map<String, String>,
        errorMarker: String?,
    ): PluginWebFetchResult = PluginWebFetchResult(
        ok = true,
        status = status,
        headers = headers,
        body = if (textual) String(bytes, Charsets.UTF_8) else "",
        bodyBase64 = if (textual) null else Base64.getEncoder().encodeToString(bytes),
        error = errorMarker,
    )

    /** 有界读取：先看 Content-Length，再逐块累计，超限返回 null（不截断） */
    private fun readBounded(response: Response): ByteArray? {
        val body = response.body ?: return ByteArray(0)
        if ((body.contentLength()) > MAX_BODY_BYTES) return null
        val stream = body.byteStream()
        val buffer = java.io.ByteArrayOutputStream()
        val chunk = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val read = stream.read(chunk)
            if (read == -1) break
            total += read
            if (total > MAX_BODY_BYTES) return null
            buffer.write(chunk, 0, read)
        }
        return buffer.toByteArray()
    }

    private fun isTextual(contentType: String?): Boolean {
        val value = contentType?.lowercase().orEmpty()
        if (value.isEmpty()) return true
        return value.startsWith("text/") ||
            value.contains("json") ||
            value.contains("xml") ||
            value.contains("javascript") ||
            value.contains("form-urlencoded")
    }

    private fun failure(message: String) = PluginWebFetchResult(ok = false, error = message)

    private fun firstGroup(regex: Regex, input: String): String? {
        val match = regex.find(input) ?: return null
        return match.groupValues.drop(1).firstOrNull { it.isNotBlank() }
    }

    internal companion object {
        const val WEB_ENTRY = "web/index.html"
        const val MAX_PAGE_BYTES = 1_536 * 1024L
        const val MAX_BODY_BYTES = 1024 * 1024L
        /** surface 运行时解析预算：与 Rust Core 的 2500ms 保持同一口径 */
        const val SURFACE_BUDGET_MS = 2_500L
        const val DEFAULT_TIMEOUT_MS = 15_000L
        const val MIN_TIMEOUT_MS = 1_000L
        const val MAX_TIMEOUT_MS = 60_000L

        /** 挑战判定只看响应体前 2KB，避免为判定特征读取整个大响应 */
        const val CHALLENGE_PEEK_BYTES = 2048L

        /** 过盾失败/取消时，附在 403 结果 `error` 字段上的标记，供调用方识别 */
        const val CHALLENGE_FAILED_MARKER = "cf_challenge_unresolved"

        val FORBIDDEN_HEADERS = setOf("host", "cookie", "content-length", "connection")

        val LINK_TAG = Regex("""<link\b[^>]*>""", RegexOption.IGNORE_CASE)
        val SCRIPT_TAG = Regex(
            """<script\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>\s*</script>""",
            RegexOption.IGNORE_CASE,
        )
        val IMG_TAG = Regex("""<img\b[^>]*>""", RegexOption.IGNORE_CASE)
        val ATTR_HREF = Regex("""\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')""", RegexOption.IGNORE_CASE)
        val ATTR_SRC = Regex("""\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')""", RegexOption.IGNORE_CASE)
        val ATTR_REL = Regex("""\brel\s*=\s*(?:"([^"]+)"|'([^']+)')""", RegexOption.IGNORE_CASE)

        /**
         * 域名白名单匹配。
         *
         * `example.com` 精确匹配；`*.example.com` 匹配其子域（不含裸域本身）。
         */
        internal fun isHostAllowed(host: String, allowlist: List<String>): Boolean {
            val target = host.lowercase()
            return allowlist.any { entry ->
                val rule = entry.trim().lowercase()
                when {
                    rule.startsWith("*.") -> {
                        val suffix = rule.removePrefix("*")
                        target.endsWith(suffix) && target.length > suffix.length
                    }
                    rule.isEmpty() -> false
                    else -> target == rule
                }
            }
        }

        /**
         * 每一跳（含重定向）的白名单校验。
         *
         * 用 network interceptor 而不是关掉 followRedirects：关掉后插件会直接收到 3xx，
         * 与现有「返回最终响应」的语义不符。抛 [IOException] 会让整次调用失败，
         * 由 [execute] 折成 `ok=false`，插件看到的是可读原因而不是内网响应。
         */
        internal fun redirectGuard(allowlist: List<String>): Interceptor = Interceptor { chain ->
            val url = chain.request().url
            if (url.scheme != "http" && url.scheme != "https") {
                throw IOException("重定向目标协议不受支持：${url.scheme}")
            }
            if (!isHostAllowed(url.host, allowlist)) {
                throw IOException("重定向目标不在白名单：${url.host}")
            }
            chain.proceed(chain.request())
        }

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(DEFAULT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .readTimeout(DEFAULT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .build()
    }
}

/**
 * 一次皮肤读取的结果：声明摘要 + 包内脚本/样式源码。
 *
 * 只给壳层注入使用，不经过桥回包，也不含地址——地址来自核心解析快照。
 */
data class SurfaceSkinAssets(
    val digest: String,
    val script: String?,
    val style: String?,
)
