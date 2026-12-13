package com.lifeboard.shared.service

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

/**
 * `plugin.web.config` 的返回。
 *
 * [config] 是插件 `webConfig(instanceId)` 给出的任意 JSON 值，宿主原样转给
 * iframe 的 `init` 消息；未实现、未信任、超时、超 64 KiB 或执行失败一律为 `null`。
 */
@Serializable
data class PluginWebConfigDto(
    val config: JsonElement? = null,
)

/**
 * `plugin.web.page` 的返回（M7）。
 *
 * [available] 为 false 时前端回到节点协议渲染；[message] 说明原因
 * （未安装、未信任、没有 web 入口、页面过大等），便于界面给出可读提示。
 */
@Serializable
data class PluginWebPageDto(
    val available: Boolean,
    val entry: String? = null,
    val html: String? = null,
    val message: String? = null,
    /** 非空表示外部网址：iframe 直接加载，不挂 sandbox */
    val external: String? = null,
    /** 查询用途：`view` / `surface` */
    val purpose: String = "view",
    val instanceId: String = "",
    /** surface 解析快照 ID；view 与无页面时为 null */
    val resolutionId: String? = null,
    /** 解析出的具体 origin；surface 无页面时为 null */
    val origin: String? = null,
    /** skin 元数据（M3 起使用） */
    val skin: PluginWebSkinDto? = null,
)

@Serializable
data class PluginWebSkinDto(
    val declarationDigest: String? = null,
)

/**
 * `http.fetch` 的返回（M7）。
 *
 * 非 2xx 仍是 [ok] = true：HTTP 状态码是业务信息，插件需要读到响应体。
 * 只有网络层失败（DNS、超时、TLS、白名单拒绝）才 `ok = false` 并给出 [error]。
 */
@Serializable
data class HttpFetchResultDto(
    val ok: Boolean,
    val status: Int = 0,
    val headers: Map<String, String> = emptyMap(),
    val body: String = "",
    val bodyBase64: String? = null,
    val error: String? = null,
)
