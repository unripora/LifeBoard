package com.lifeboard.shared.service

import kotlinx.serialization.Serializable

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
