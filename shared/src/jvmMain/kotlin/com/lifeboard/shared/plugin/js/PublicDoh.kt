package com.lifeboard.shared.plugin.js

import java.net.InetAddress
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * 宿主浏览器回环代理使用的 Cloudflare DoH 解析入口。
 * 只查询指定域名并返回公网地址；失败抛出异常，不回落系统 DNS。
 */
fun resolveCloudflareDoh(
    host: String,
    timeoutMillis: Long = 10_000,
    endpoint: String? = null,
): List<InetAddress> {
    require(host.isNotBlank()) { "host 不能为空" }
    require(timeoutMillis in 1..60_000) { "timeoutMillis 超出范围" }
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis)
    val dohUrl = endpoint?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
        require(raw.length <= 2048) { "DoH 地址过长" }
        val url = raw.toHttpUrlOrNull() ?: error("DoH 地址格式不正确")
        require(url.isHttps && url.username.isEmpty() && url.password.isEmpty()) {
            "DoH 地址必须为 HTTPS 且不能包含用户信息"
        }
        url
    }
    val dns = if (dohUrl == null) {
        CloudflareJsonDns(host, deadline)
    } else {
        CloudflareJsonDns(host, deadline, dohUrl)
    }
    return dns.lookup(host)
}
