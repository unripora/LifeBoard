package com.lifeboard.app.web

import android.net.Uri
import android.content.Context
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.builtins.serializer

/**
 * 插件侧 `ctx.surface.json` 的 Android 实现。
 *
 * ## 为什么需要
 *
 * 站点用 Cloudflare 这类防线挡「机器客户端」时，`ctx.http` 从宿主进程直连会被 403；
 * 而插件自己的沉浸页发起的**同源 GET** 带着真实浏览器指纹与登录态，能正常返回。
 * 本对象只做三件事：解析规格、校验安全边界、转交 [SurfaceWebRegistry] 去请求。
 *
 * ## 安全边界
 *
 * 1. **origin 白名单**：目标必须落在该插件 manifest `httpAllowlist` 声明的主机内。
 *    这是防越权的唯一依据——插件不能借用户登录态读别的站点。
 * 2. **只允许 GET**：接口没有 method 参数，平台实现也只发 GET。
 * 3. **限流/大小/超时**：由 [SurfaceWebRegistry.fetchJsonWithOptions] 与 [SurfacePageIo] 强制。
 *
 * @param allowlist 该插件 manifest 声明的主机白名单，由加载器在装配时绑定
 */
class SurfaceJsonChannel(
    private val allowlist: () -> List<String>,
    private val context: Context,
) {

    suspend fun fetch(pluginId: String, specJson: String): String {
        if (pluginId.isBlank()) return failure("缺少插件 id")
        val spec = runCatching {
            Json.parseToJsonElement(specJson) as? JsonObject
        }.getOrNull() ?: return failure("取数规格不是合法的 JSON 对象")
        val url = (spec["url"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
        if (url.isEmpty()) return failure("取数规格缺少 url")

        val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return failure("url 不合法")
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (scheme != "http" && scheme != "https") return failure("只支持 http(s) 地址")
        if (!uri.userInfo.isNullOrEmpty()) return failure("url 不能带用户信息")
        val host = uri.host?.lowercase()?.trimEnd('.').orEmpty()
        if (host.isEmpty()) return failure("url 缺少主机")

        val hosts = allowlist()
        if (hosts.isEmpty()) return failure("插件未声明 httpAllowlist，不能取站点数据")
        if (!matchesAllowlist(host, hosts)) {
            return failure("目标站点 $host 不在插件声明的 httpAllowlist 内")
        }

        val options = withContext(Dispatchers.IO) {
            SurfaceNetworkOptions.forPlugin(context, pluginId, "")
        }
        if (options.isFailure) {
            return failure(options.exceptionOrNull()?.message ?: "当前网络方案不支持页面取数")
        }
        // 取数走沉浸页同一套控制器/Profile：优先复用当前打开的外站页
        return withContext(Dispatchers.Main) {
            SurfaceWebRegistry.fetchJson(pluginId, url, options.getOrThrow())
        }
    }

    /** `*.example.com` 与 `example.com` 都匹配自身或子域 */
    private fun matchesAllowlist(host: String, allowlist: List<String>): Boolean =
        allowlist.any { raw ->
            val item = raw.lowercase().trim().removePrefix("*.").trimEnd('.')
            item.isNotEmpty() && (host == item || host.endsWith(".$item"))
        }

    private fun failure(message: String): String =
        """{"ok":false,"error":${Json.encodeToString(String.serializer(), message)}}"""
}
