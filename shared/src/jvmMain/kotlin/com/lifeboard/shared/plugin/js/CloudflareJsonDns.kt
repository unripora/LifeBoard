package com.lifeboard.shared.plugin.js

import com.lifeboard.shared.plugin.json.PluginJsonObject
import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.net.InetAddress
import java.net.Proxy
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit

/** 每次请求独立选择路由。固定本次代理，避免代理失败后 OkHttp 再用系统 DNS 直连。 */
internal class PluginDohRoute private constructor(val mode: String, val client: OkHttpClient) {
    companion object {
        fun select(base: OkHttpClient, url: HttpUrl, deadline: Long?, dohEndpoint: String? = null): PluginDohRoute {
            val proxy = base.proxy ?: base.proxySelector.select(url.toUri()).firstOrNull() ?: Proxy.NO_PROXY
            val builder = base.newBuilder().proxy(proxy).followRedirects(false).followSslRedirects(false)
                .connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
            if (proxy.type() != Proxy.Type.DIRECT) return PluginDohRoute("proxy", builder.build())
            val endpoint = dohEndpoint?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
                require(raw.length <= 2048) { "DoH 地址过长" }
                val parsed = raw.toHttpUrlOrNull() ?: error("DoH 地址格式不正确")
                require(parsed.isHttps && parsed.username.isEmpty() && parsed.password.isEmpty()) {
                    "DoH 地址必须为 HTTPS 且不能包含用户信息"
                }
                parsed
            }
            val dns = if (endpoint == null) {
                CloudflareJsonDns(url.host, deadline)
            } else {
                CloudflareJsonDns(url.host, deadline, endpoint)
            }
            return PluginDohRoute("cloudflare", builder.dns(dns).build())
        }
    }
}

/** 独立、无 Cookie 的查询通道，不继承插件的请求头、证书、拦截器或连接池。 */
internal class CloudflareJsonDns(
    private val target: String,
    private val deadline: Long? = null,
    private val endpoint: HttpUrl = DEFAULT_ENDPOINT,
) : Dns {
    private val calls: Call.Factory = if (endpoint == DEFAULT_ENDPOINT) resolver else resolverFor(endpoint)

    override fun lookup(hostname: String): List<InetAddress> {
        if (hostname != target) throw UnknownHostException("DoH 仅允许查询原域名")
        val addresses = linkedSetOf<InetAddress>()
        var failure: java.io.IOException? = null
        for (type in listOf("A", "AAAA")) {
            // 两种记录独立，单栈网络只需其中一类有可用地址。
            try {
                addresses.addAll(query(type))
            } catch (error: java.io.IOException) {
                if (failure == null) failure = error
            } catch (error: Exception) {
                if (failure == null) failure = java.io.IOException("DoH 响应非法", error)
            }
        }
        if (addresses.isEmpty()) {
            failure?.let { throw it }
            throw UnknownHostException("Cloudflare DoH 未返回可用地址")
        }
        return addresses.toList()
    }

    private fun query(type: String): List<InetAddress> {
        val url = endpoint.newBuilder().addQueryParameter("name", target)
            .addQueryParameter("type", type).build()
        val call = calls.newCall(Request.Builder().url(url).header("Accept", "application/dns-json").build())
        deadline?.let {
            val remaining = it - System.nanoTime()
            if (remaining <= 0) throw java.net.SocketTimeoutException("DoH 请求超时")
            call.timeout().timeout(minOf(remaining, TimeUnit.SECONDS.toNanos(5)), TimeUnit.NANOSECONDS)
        }
        return call.execute().use { response ->
            if (!response.isSuccessful) throw java.io.IOException("DoH HTTP ${response.code}")
            val source = response.body?.source() ?: throw java.io.IOException("DoH 响应为空")
            if (source.request(65537L)) throw java.io.IOException("DoH 响应超限")
            val json = try {
                PluginJsonObject(source.readUtf8())
            } catch (error: Exception) {
                throw java.io.IOException("DoH 响应格式错误", error)
            }
            val status = json.optInt("Status", -1)
            if (status == 3) return emptyList()
            if (status != 0) throw java.io.IOException("DoH DNS 状态异常：$status")
            if (json.optBoolean("TC", false)) throw java.io.IOException("DoH 响应被截断")
            val answer = json.optJSONArray("Answer") ?: return emptyList()
            val expected = if (type == "A") 1 else 28
            (0 until answer.length()).mapNotNull { i ->
                val record = answer.optJSONObject(i) ?: return@mapNotNull null
                if (record.optInt("type") != expected) return@mapNotNull null
                literal(record.optString("data"), expected)
            }
        }
    }

    // getByName 只能接收已校验的 IPv6 字面量，绝不把 DNS 返回的任意文本交给系统解析。
    private fun literal(text: String, type: Int): InetAddress? {
        val bytes = if (type == 1) {
            val parts = text.split('.')
            if (parts.size != 4) return null
            ByteArray(4) { i ->
                val n = parts[i].toIntOrNull() ?: return null
                if (n !in 0..255 || n.toString() != parts[i]) return null
                n.toByte()
            }
        } else {
            if (':' !in text || !v6.matches(text)) return null
            val addr = try { InetAddress.getByName(text) } catch (_: UnknownHostException) { return null }
            if (addr.address.size != 16) return null
            addr.address
        }
        val address = InetAddress.getByAddress(target, bytes)
        if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isSiteLocalAddress ||
            address.isLinkLocalAddress || address.isMulticastAddress ||
            (bytes.size == 16 && (bytes[0].toInt() and 0xfe) == 0xfc)
        ) return null
        return address
    }

    private companion object {
        private val DEFAULT_ENDPOINT = "https://cloudflare-dns.com/dns-query".toHttpUrl()
        private val v6 = Regex("[a-fA-F0-9:]{2,39}")
        private val resolver by lazy { resolverFor(DEFAULT_ENDPOINT) }

        private fun resolverFor(endpoint: HttpUrl): OkHttpClient {
            val endpointDns = if (endpoint.host.equals("cloudflare-dns.com", ignoreCase = true)) {
                CloudflareEndpointDns
            } else {
                Dns.SYSTEM
            }
            return OkHttpClient.Builder()
                .proxy(Proxy.NO_PROXY)
                .dns(endpointDns)
                .cookieJar(okhttp3.CookieJar.NO_COOKIES)
                .connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
                .followRedirects(false)
                .followSslRedirects(false)
                // 保留连接失败重试，使 OkHttp 可尝试 Bootstrap DNS 返回的其它 IP。
                .retryOnConnectionFailure(true)
                .callTimeout(5, TimeUnit.SECONDS)
                .build()
        }
    }

    private object CloudflareEndpointDns : Dns {
        override fun lookup(hostname: String): List<InetAddress> {
            if (!hostname.equals("cloudflare-dns.com", ignoreCase = true)) {
                throw UnknownHostException("DoH bootstrap host 不匹配")
            }
            return listOf(
                InetAddress.getByAddress(hostname, byteArrayOf(1, 1, 1, 1)),
                InetAddress.getByAddress(hostname, byteArrayOf(1, 0, 0, 1)),
                InetAddress.getByName("2606:4700:4700::1111"),
                InetAddress.getByName("2606:4700:4700::1001"),
            )
        }
    }
}
