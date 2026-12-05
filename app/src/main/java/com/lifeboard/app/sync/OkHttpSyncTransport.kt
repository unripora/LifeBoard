package com.lifeboard.app.sync

import android.util.Base64
import okhttp3.Credentials
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import uniffi.lifeboard_core.HostSyncTransport
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * 同步传输的 Android 实现（M3）。
 *
 * 实现核心的 `HostSyncTransport` 回调，网络在这里、合并与落地在 Rust。
 * 两条通道共用同一套 HTTP 行为，只有鉴权头与根地址不同：
 *
 * - WebDAV：Basic 认证 + `MKCOL` 建目录
 * - Cloudflare：`Authorization: Bearer`，目录由 Worker 端隐含存在
 *
 * ## 重定向为什么不交给 OkHttp
 *
 * OkHttp 自动跟随会把 `Authorization` 带到新地址。跨域重定向时凭据会泄漏给
 * 目标主机，所以这里手动跟随，且只在同源请求上补鉴权头（与桌面 reqwest 实现一致）。
 *
 * ## 返回值
 *
 * 统一 JSON 信封：成功 `{"ok":true,...}`，失败 `{"ok":false,"kind","message"}`。
 * `kind` 由核心转回 `TransportError`，不在 FFI 边界多造一套枚举。
 */
internal class OkHttpSyncTransport(
    private val channel: String,
    private val user: String,
    private val password: String,
    private val token: String,
) : HostSyncTransport {

    private val client = OkHttpClient.Builder()
        .connectTimeout(CONNECT_TIMEOUT, TimeUnit.SECONDS)
        .readTimeout(REQUEST_TIMEOUT, TimeUnit.SECONDS)
        .writeTimeout(REQUEST_TIMEOUT, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    private val basicAuth = Credentials.basic(user, password)

    override fun ensureDir(url: String): String {
        // Cloudflare 的 key 由 Worker 落在 R2，没有目录概念
        if (channel == AndroidSyncConfig.CHANNEL_CLOUDFLARE) return ok()
        return runCatching { send("MKCOL", url, null, null) }.fold(
            onSuccess = { response ->
                when (response.status) {
                    // 405：目录已存在；301/302：服务端要求带斜杠，视为可用；
                    // 403：部分服务端（坚果云/Alist/群晖）对「已存在的目录」回 403 而不是 405。
                    // 这里继续往下走：真正无权限时，后续读取/写入会给出明确错误，
                    // 不会让「目录已存在」把整次同步挡在建目录这一步。
                    200, 201, 204, 301, 302, 403, 405 -> ok()
                    401 -> error("unauthorized", "认证失败，请检查账号或密码")
                    else -> error("protocol", "创建目录被拒绝（MKCOL ${response.status}）")
                }
            },
            onFailure = ::networkError,
        )
    }

    override fun get(url: String): String {
        return runCatching { send("GET", url, null, null) }.fold(
            onSuccess = { response ->
                when (response.status) {
                    200, 206 -> JSONObject()
                        .put("ok", true)
                        .put("found", true)
                        .put("etag", response.etag ?: JSONObject.NULL)
                        .put("data", Base64.encodeToString(response.bytes, Base64.NO_WRAP))
                        .toString()

                    404 -> JSONObject().put("ok", true).put("found", false).toString()
                    401 -> error("unauthorized", "认证失败，请检查账号或密码")
                    403 -> error("protocol", "读取被拒绝（403）：请确认账号对该目录有读取权限")
                    else -> error("protocol", "GET 返回 ${response.status}")
                }
            },
            onFailure = ::networkError,
        )
    }

    override fun put(url: String, body: ByteArray, ifMatch: String?): String {
        return runCatching { send("PUT", url, body, ifMatch) }.fold(
            onSuccess = { response ->
                when (response.status) {
                    200, 201, 204 -> JSONObject()
                        .put("ok", true)
                        .put("etag", response.etag ?: JSONObject.NULL)
                        .toString()

                    412 -> error("precondition_failed", "远端已被其他设备修改")
                    401 -> error("unauthorized", "认证失败，请检查账号或密码")
                    403 -> error(
                        "protocol",
                        "写入被拒绝（403）：请确认 WebDAV 地址指向一个可写目录，" +
                            "通常需要先在网盘里建好该文件夹",
                    )

                    404, 409 -> error(
                        "protocol",
                        "目录不存在或路径冲突（${
                            response.status
                        }）：请先在你的网盘里创建同步目录",
                    )

                    else -> error("protocol", "PUT 返回 ${response.status}")
                }
            },
            onFailure = ::networkError,
        )
    }

    private fun send(
        method: String,
        url: String,
        body: ByteArray?,
        ifMatch: String?,
    ): WireResponse {
        val origin = url.toHttpUrl()
        var current = origin
        for (attempt in 0..MAX_REDIRECTS) {
            val response = execute(method, current, origin, body, ifMatch)
            val location = response.location
            if (response.status in 300..399 && location != null && attempt < MAX_REDIRECTS) {
                current = current.resolve(location) ?: throw IOException("重定向地址无效")
                continue
            }
            return response
        }
        throw IOException("重定向次数过多")
    }

    private fun execute(
        method: String,
        target: HttpUrl,
        origin: HttpUrl,
        body: ByteArray?,
        ifMatch: String?,
    ): WireResponse {
        val builder = Request.Builder().url(target)
        if (canCarryCredentials(origin, target)) {
            builder.header(
                "Authorization",
                if (channel == AndroidSyncConfig.CHANNEL_CLOUDFLARE) "Bearer $token" else basicAuth,
            )
        }
        if (body == null) {
            builder.method(method, null)
        } else {
            builder.method(method, body.toRequestBody(OCTET_STREAM))
        }
        // 核心用裸星号表示仅在对象不存在时创建；正常实体标签保留引号。
        ifMatch?.let { tag ->
            if (tag == "*") builder.header("If-None-Match", "*")
            else builder.header("If-Match", tag)
        }

        client.newCall(builder.build()).execute().use { response ->
            return WireResponse(
                status = response.code,
                location = response.header("Location"),
                etag = response.header("ETag"),
                bytes = response.body?.bytes() ?: ByteArray(0),
            )
        }
    }

    /**
     * 是否可以把凭据带到这个地址。
     *
     * 同源自然可以；额外允许「同主机 http → https」的升级重定向——
     * 常见于服务端强制 https，把凭据在这里丢掉会表现为 401/403。
     * 反向的 https → http 降级属于明文泄露，仍然拒绝。
     */
    private fun canCarryCredentials(origin: HttpUrl, target: HttpUrl): Boolean {
        if (origin.host != target.host) return false
        if (origin.scheme == target.scheme) return origin.port == target.port
        return origin.scheme == "http" && target.scheme == "https"
    }

    private fun ok(): String = JSONObject().put("ok", true).toString()

    private fun error(kind: String, message: String): String = JSONObject()
        .put("ok", false)
        .put("kind", kind)
        .put("message", message)
        .toString()

    private fun networkError(failure: Throwable): String =
        error("network", failure.message ?: failure.javaClass.simpleName)

    private data class WireResponse(
        val status: Int,
        val location: String?,
        val etag: String?,
        val bytes: ByteArray,
    )

    private companion object {
        const val CONNECT_TIMEOUT = 8L
        const val REQUEST_TIMEOUT = 30L
        const val MAX_REDIRECTS = 4
        val OCTET_STREAM = "application/octet-stream".toMediaType()
    }
}
