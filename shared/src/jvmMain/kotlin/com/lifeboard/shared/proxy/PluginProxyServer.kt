package com.lifeboard.shared.proxy

import com.lifeboard.shared.bridge.BridgeJson
import com.lifeboard.shared.bridge.BridgeParamException
import com.lifeboard.shared.platform.PluginWebFetchRequest
import com.lifeboard.shared.platform.PluginWebFetchResult
import com.lifeboard.shared.plugin.js.JsPluginManifest
import com.lifeboard.shared.plugin.web.SharedPluginWebBackend
import com.lifeboard.shared.service.HttpFetchResultDto
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.net.URI

/**
 * 代理服务真正需要的网络能力。
 *
 * 抽成接口而不是直接依赖 `SharedPluginWebBackend`：测试要能在不起 OkHttp、
 * 不读插件包的前提下验证端口行为。生产实现是 `SharedPluginWebBackend`。
 */
interface ProxyFetchBackend {

    /** manifest 声明的白名单；null 表示插件未安装或 manifest 不可读 */
    suspend fun manifestAllowlist(pluginId: String): List<String>?

    /** 生效白名单：覆盖值优先，其次 manifest */
    suspend fun effectiveAllowlist(pluginId: String): List<String>?

    suspend fun fetch(
        pluginId: String,
        request: PluginWebFetchRequest,
        instanceId: String,
    ): PluginWebFetchResult

    suspend fun fetch(pluginId: String, request: PluginWebFetchRequest): PluginWebFetchResult =
        fetch(pluginId, request, "")
}

/**
 * 本地网络代理端口（M7b）。
 *
 * ## 它解决什么
 *
 * M7 的 `http.fetch` 让插件能联网，但每个请求都要从 iframe 经 `postMessage`
 * 到宿主前端、再到 Kotlin。请求一多，这条链路既慢又难写。这里在宿主进程内
 * 起一个只服务代理的小端口，插件直接 `fetch('http://127.0.0.1:port/fetch')`。
 *
 * ## 安全边界
 *
 * - 默认只绑 `127.0.0.1`；要开放到局域网必须显式二次确认。
 * - 所有 `/fetch` 都要 `X-Plugin-Token`，token 决定插件身份，请求体里不接受 pluginId。
 * - 白名单与 `http.fetch` 共用同一套判定，不会出现「桥里拦、端口里放」。
 * - 端口只认 `/fetch`，插件无法借它调用主桥方法。
 */
class PluginProxyServer(
    private val web: ProxyFetchBackend,
    private val store: PluginProxyStore,
) {

    private var server: MiniHttpServer? = null
    private var actualPort: Int = 0
    private var runningHost: String? = null

    val config: ProxyConfig
        get() = store.config()

    /** 壳层启动时调用：配置里 enabled 就恢复监听 */
    fun restore() {
        val current = store.config()
        if (!current.enabled) return
        synchronized(this) {
            if (server != null) return
            startServer(current)
        }
    }

    @Synchronized
    fun status(): PluginProxyStatusDto = buildStatus(store.config())

    @Synchronized
    fun configure(request: PluginProxyConfigureRequest): PluginProxyStatusDto {
        val current = store.config()
        val host = request.host?.trim()?.takeIf { it.isNotEmpty() } ?: current.host
        if (host != ProxyConfig.DEFAULT_HOST && host != ProxyConfig.REMOTE_HOST) {
            return buildStatus(current, "绑定地址只支持 ${ProxyConfig.DEFAULT_HOST} 或 ${ProxyConfig.REMOTE_HOST}")
        }
        val port = (request.port ?: current.port).coerceIn(0, 65535)
        val ipAllowlist = (request.ipAllowlist ?: current.ipAllowlist)
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .distinct()
        // 只有绑 0.0.0.0 时保留确认标记；切回本机即视为风险已解除
        val remoteConfirmed =
            if (host == ProxyConfig.REMOTE_HOST) request.remoteConfirmed || current.remoteConfirmed else false

        if (request.enabled && host == ProxyConfig.REMOTE_HOST && !remoteConfirmed) {
            return buildStatus(current, "绑定 0.0.0.0 允许局域网访问，需要二次确认", requiresConfirmation = true)
        }

        val next = ProxyConfig(
            enabled = request.enabled,
            host = host,
            port = port,
            remoteConfirmed = remoteConfirmed,
            ipAllowlist = ipAllowlist,
        )
        store.updateConfig(next)
        if (!next.enabled) {
            stopServer()
            return buildStatus(next)
        }
        return startServer(next)
    }

    fun token(pluginId: String, rotate: Boolean): PluginProxyTokenDto = PluginProxyTokenDto(
        pluginId = pluginId,
        token = store.tokenFor(pluginId, rotate),
    )

    fun audits(limit: Int): List<PluginProxyAuditEntryDto> =
        store.records(limit).map(ProxyAuditEntry::toDto)

    suspend fun allowlist(pluginId: String): PluginProxyAllowlistDto {
        val manifest = web.manifestAllowlist(pluginId).orEmpty()
        val override = store.allowlistOverride(pluginId)
        return PluginProxyAllowlistDto(
            pluginId = pluginId,
            manifest = manifest,
            override = override,
            effective = override ?: manifest,
            overridden = override != null,
        )
    }

    suspend fun setAllowlist(
        pluginId: String,
        entries: List<String>,
        reset: Boolean,
    ): PluginProxyAllowlistDto {
        if (reset) {
            store.setAllowlistOverride(pluginId, null)
        } else {
            val normalized = entries.map { raw ->
                JsPluginManifest.normalizeAllowlistEntry(raw)
                    ?: throw BridgeParamException("白名单条目不合法：\"$raw\"（只接受域名或 *.域名）")
            }.distinct()
            store.setAllowlistOverride(pluginId, normalized)
        }
        return allowlist(pluginId)
    }

    @Synchronized
    fun stop() = stopServer()

    // ───────── 监听 ─────────

    private fun startServer(config: ProxyConfig): PluginProxyStatusDto {
        stopServer()
        var lastError: String? = null
        for (attempt in 0 until MAX_BIND_ATTEMPTS) {
            val bindPort = if (attempt == 0) config.port else 0
            try {
                val mini = MiniHttpServer(config.host, bindPort, ::handle)
                val bound = mini.start()
                server = mini
                actualPort = bound
                runningHost = config.host
                println("[LifeBoard] 插件代理已启动：${baseUrlOf(config.host, bound)}")
                return buildStatus(config)
            } catch (e: Exception) {
                lastError = e.message
            }
        }
        return buildStatus(config, "端口绑定失败：${lastError ?: "未知错误"}")
    }

    private fun stopServer() {
        server?.let { mini ->
            runCatching { mini.stop() }
            println("[LifeBoard] 插件代理已停止")
        }
        server = null
        actualPort = 0
        runningHost = null
    }

    private fun buildStatus(
        config: ProxyConfig,
        message: String? = null,
        requiresConfirmation: Boolean = false,
    ): PluginProxyStatusDto {
        val running = server != null
        val host = runningHost ?: config.host
        return PluginProxyStatusDto(
            available = true,
            enabled = config.enabled,
            running = running,
            host = host,
            port = config.port,
            actualPort = if (running) actualPort else 0,
            baseUrl = if (running) baseUrlOf(host, actualPort) else null,
            remote = host == ProxyConfig.REMOTE_HOST,
            remoteConfirmed = config.remoteConfirmed,
            requiresConfirmation = requiresConfirmation,
            ipAllowlist = config.ipAllowlist,
            message = message,
        )
    }

    // ───────── 请求处理 ─────────

    private fun handle(request: MiniHttpRequest): MiniHttpResponse {
        val cors = corsHeaders(request)
        if (request.method == "OPTIONS") {
            return MiniHttpResponse(
                status = 204,
                headers = cors + mapOf("Cache-Control" to "no-store"),
            )
        }

        val boundHost = runningHost ?: store.config().host
        if (!isIpAllowed(request.remoteAddress, boundHost, store.config().ipAllowlist)) {
            return respond(403, errorJson("来源 IP 不在白名单"), cors)
        }

        return when (request.path) {
            "/health" -> respond(200, """{"ok":true,"app":"lifeboard-proxy"}""", cors)
            "/fetch" -> if (request.method == "POST") {
                handleFetch(request, cors)
            } else {
                respond(405, errorJson("只支持 POST"), cors)
            }
            else -> respond(404, errorJson("未知路径"), cors)
        }
    }

    private fun handleFetch(request: MiniHttpRequest, cors: Map<String, String>): MiniHttpResponse {
        val token = request.headers["x-plugin-token"].orEmpty()
        val pluginId = store.pluginIdForToken(token)
        if (pluginId == null) {
            audit(pluginId = "-", method = "-", url = "-", status = 401, ok = false, error = "token 无效")
            return respond(401, errorJson("token 无效，请在插件详情页查看令牌"), cors)
        }

        val payload = parsePayload(request.body)
            ?: return reject(pluginId, "-", "-", 400, "请求体不是合法 JSON", cors)

        val urlText = payload.url?.trim().orEmpty()
        val uri = runCatching { URI(urlText) }.getOrNull()
        val scheme = uri?.scheme?.lowercase()
        val host = uri?.host?.lowercase()
        if (uri == null || host.isNullOrBlank() || (scheme != "http" && scheme != "https")) {
            return reject(pluginId, payload.method ?: "-", urlText, 400, "url 不合法：${urlText.take(120)}", cors)
        }

        val allowlist = runCatching { runBlocking { web.effectiveAllowlist(pluginId) } }.getOrNull()
            ?: return reject(pluginId, payload.method ?: "-", urlText, 400, "插件未安装或 manifest 不可读", cors)
        if (allowlist.isEmpty() || !SharedPluginWebBackend.isHostAllowed(host, allowlist)) {
            return reject(pluginId, payload.method ?: "-", urlText, 403, "域名不在白名单：$host", cors)
        }

        val method = payload.method?.trim()?.uppercase()?.takeIf { it.isNotEmpty() } ?: "GET"
        val result = runCatching {
            runBlocking {
                web.fetch(
                    pluginId,
                    PluginWebFetchRequest(
                        url = urlText,
                        method = method,
                        headers = payload.headers,
                        body = payload.body,
                        timeoutMs = payload.timeoutMs,
                    ),
                )
            }
        }.getOrElse { PluginWebFetchResult(ok = false, error = it.message ?: "网络请求失败") }

        audit(pluginId, method, urlText, 200, result.ok, result.error)
        val dto = HttpFetchResultDto(
            ok = result.ok,
            status = result.status,
            headers = result.headers,
            body = result.body,
            bodyBase64 = result.bodyBase64,
            error = result.error,
        )
        return respond(
            status = 200,
            json = BridgeJson.encodeToString(HttpFetchResultDto.serializer(), dto),
            cors = cors,
        )
    }

    private fun reject(
        pluginId: String,
        method: String,
        url: String,
        status: Int,
        message: String,
        cors: Map<String, String>,
    ): MiniHttpResponse {
        audit(pluginId, method, url, status, ok = false, error = message)
        return respond(status, errorJson(message), cors)
    }

    private fun audit(
        pluginId: String,
        method: String,
        url: String,
        status: Int,
        ok: Boolean,
        error: String?,
    ) {
        store.record(
            ProxyAuditEntry(
                time = System.currentTimeMillis(),
                pluginId = pluginId,
                method = method,
                url = url,
                status = status,
                ok = ok,
                error = error,
            ),
        )
    }

    // ───────── 协议细节 ─────────

    private data class FetchPayload(
        val url: String?,
        val method: String?,
        val headers: Map<String, String>,
        val body: String?,
        val timeoutMs: Long?,
    )

    private fun parsePayload(bytes: ByteArray): FetchPayload? {
        val root = runCatching {
            BridgeJson.parseToJsonElement(bytes.toString(Charsets.UTF_8)) as? JsonObject
        }.getOrNull() ?: return null
        val headers = (root["headers"] as? JsonObject)
            ?.mapNotNull { (key, value) ->
                (value as? JsonPrimitive)?.takeIf { it.isString }?.let { key to it.content }
            }
            ?.toMap()
            .orEmpty()
        return FetchPayload(
            url = (root["url"] as? JsonPrimitive)?.takeIf { it.isString }?.content,
            method = (root["method"] as? JsonPrimitive)?.takeIf { it.isString }?.content,
            headers = headers,
            body = (root["body"] as? JsonPrimitive)?.takeIf { it.isString }?.content,
            timeoutMs = (root["timeoutMs"] as? JsonPrimitive)?.longOrNull,
        )
    }

    private fun corsHeaders(request: MiniHttpRequest): Map<String, String> {
        val headers = LinkedHashMap<String, String>()
        headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        headers["Access-Control-Allow-Headers"] = "content-type, x-plugin-token"
        headers["Access-Control-Max-Age"] = "600"
        headers["Vary"] = "Origin"
        val origin = request.headers["origin"]
        if (origin != null && origin in ALLOWED_ORIGINS) {
            headers["Access-Control-Allow-Origin"] = origin
        }
        if (request.headers["access-control-request-private-network"].equals("true", ignoreCase = true)) {
            headers["Access-Control-Allow-Private-Network"] = "true"
        }
        return headers
    }

    private fun respond(status: Int, json: String, cors: Map<String, String>): MiniHttpResponse {
        val headers = LinkedHashMap(cors)
        headers["Content-Type"] = "application/json; charset=utf-8"
        headers["Cache-Control"] = "no-store"
        return MiniHttpResponse(status, headers, json.toByteArray(Charsets.UTF_8))
    }

    private fun errorJson(message: String): String = buildJsonObject {
        put("ok", false)
        put("error", message)
    }.toString()

    private fun baseUrlOf(host: String, port: Int): String = "http://${displayHost(host)}:$port"

    private fun displayHost(host: String): String =
        if (host == ProxyConfig.REMOTE_HOST) ProxyConfig.DEFAULT_HOST else host

    companion object {
        private const val MAX_BIND_ATTEMPTS = 3

        /** 沙箱 iframe 的 origin 是字面量 `null`；两个自定义 scheme 对应桌面/安卓壳，
         *  回环 http 是 Android 新版宿主页 */
        val ALLOWED_ORIGINS: Set<String> = setOf(
            "null",
            "lifeboard://app",
            "http://127.0.0.1:18412",
            "https://appassets.lifeboard.local",
        )

        /**
         * 来源 IP 白名单只对 0.0.0.0 生效；绑本机时任何来源都只能来自回环，无需再判。
         */
        fun isIpAllowed(remote: String, boundHost: String, allowlist: List<String>): Boolean {
            if (boundHost != ProxyConfig.REMOTE_HOST) return true
            if (allowlist.isEmpty()) return true
            return allowlist.any { it.trim() == remote }
        }
    }
}
