package com.lifeboard.shared.plugin.js

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Base64

/**
 * 宿主注入的 ECH 出站通道：Android 经 UniFFI 调 Rust 核心（`lifeboard-core` 的
 * `ech_http_send` / `ech_resolve_host`），桌面与单元测试注入自己的实现。
 *
 * 入参/返回均为统一 JSON 信封；网络协议（DoH / ECH / 指纹 / 重定向）不在 Kotlin 重复实现。
 */
interface PluginEchTransport {
    /** 请求 JSON → 信封 JSON（见 [buildEchRequestJson]）。 */
    fun send(requestJson: String): String

    /** 解析主机，返回地址条数信封 JSON。 */
    fun resolveHost(
        dohEndpoint: String,
        host: String,
        echQueryName: String?,
        timeoutMs: Long,
    ): String
}

/** 解析后的 ECH 信封。 */
internal data class EchReply(
    val ok: Boolean,
    val kind: String = "other",
    val message: String = "",
    val status: Int = 0,
    val headers: List<Pair<String, String>> = emptyList(),
    val body: ByteArray = ByteArray(0),
    val truncated: Boolean = false,
    val echAccepted: Boolean = false,
    val addressCount: Int = 0,
)

internal const val ECH_DEFAULT_TIMEOUT_MS = 30_000L
internal const val ECH_MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/** 构造 Rust `ech_http_send` 请求 JSON。 */
internal fun buildEchRequestJson(
    method: String,
    url: String,
    headers: List<Pair<String, String>>,
    body: ByteArray?,
    dohEndpoint: String,
    echQueryName: String?,
    timeoutMs: Long,
    follow: Boolean,
    maxBytes: Int,
): String = buildJsonObject {
    put("method", method)
    put("url", url)
    put(
        "headers",
        buildJsonArray {
            headers.forEach { (name, value) ->
                add(buildJsonArray {
                    add(JsonPrimitive(name))
                    add(JsonPrimitive(value))
                })
            }
        },
    )
    if (body != null) put("bodyBase64", Base64.getEncoder().encodeToString(body))
    put("dohEndpoint", dohEndpoint)
    if (!echQueryName.isNullOrBlank()) put("echQueryName", echQueryName)
    put("timeoutMs", timeoutMs)
    put("follow", follow)
    put("maxBytes", maxBytes)
}.toString()

internal fun parseEchEnvelope(raw: String): EchReply {
    val root = runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull()
        ?: return EchReply(ok = false, kind = "other", message = "ECH 通道返回格式不正确")
    val ok = (root["ok"] as? JsonPrimitive)?.content == "true"
    if (!ok) {
        return EchReply(
            ok = false,
            kind = (root["kind"] as? JsonPrimitive)?.content ?: "other",
            message = (root["message"] as? JsonPrimitive)?.content ?: "ECH 请求失败",
        )
    }
    val result = root["result"] as? JsonObject
        ?: return EchReply(ok = false, kind = "other", message = "ECH 结果为空")
    val headers = (result["headers"] as? JsonArray)?.mapNotNull { item ->
        val pair = item as? JsonArray ?: return@mapNotNull null
        val name = (pair.getOrNull(0) as? JsonPrimitive)?.content ?: return@mapNotNull null
        val value = (pair.getOrNull(1) as? JsonPrimitive)?.content ?: return@mapNotNull null
        name to value
    }.orEmpty()
    val body = (result["bodyBase64"] as? JsonPrimitive)?.content
        ?.let { runCatching { Base64.getDecoder().decode(it) }.getOrNull() }
        ?: ByteArray(0)
    fun boolOf(key: String): Boolean = (result[key] as? JsonPrimitive)?.content == "true"
    fun intOf(key: String): Int = (result[key] as? JsonPrimitive)?.content?.toIntOrNull() ?: 0
    return EchReply(
        ok = true,
        status = intOf("status"),
        headers = headers,
        body = body,
        truncated = boolOf("truncated"),
        echAccepted = boolOf("echAccepted"),
        addressCount = intOf("addressCount"),
    )
}
