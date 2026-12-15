package com.lifeboard.shared.plugin.js

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.net.ConnectException
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException

/**
 * 网络分项诊断（DNS / HTTP）。只返回错误类别、耗时、状态与方案版本；
 * 不采集 URL、域名、响应正文、Cookie 或代理凭据。
 */
object NetworkDiagnostics {
    private const val TIMEOUT_MS = 8000L

    fun diagnoseDns(raw: String?, pluginId: String, host: String): String {
        val profile = try {
            PluginNetworkProfile.select(raw, pluginId)
        } catch (_: Exception) {
            return result(false, "dns", 0, errorKind = "config")
        }
        val clean = host.trim().trimEnd('.').lowercase()
        if (clean.isEmpty() || clean.length > 253 ||
            clean.any { !(it.isLetterOrDigit() || it == '-' || it == '.') }
        ) {
            return result(false, "dns", 0, errorKind = "invalid", profile = profile)
        }
        val started = System.nanoTime()
        return try {
            val count = if (profile?.mode == "cloudflare") {
                resolveCloudflareDoh(clean, TIMEOUT_MS, profile?.dohUrl).size
            } else {
                InetAddress.getAllByName(clean).size
            }
            result(true, "dns", elapsed(started), addressCount = count, profile = profile)
        } catch (error: Exception) {
            result(false, "dns", elapsed(started), errorKind = classify(error), profile = profile)
        }
    }

    fun diagnoseHttp(raw: String?, pluginId: String, url: String): String {
        val profile = try {
            PluginNetworkProfile.select(raw, pluginId)
        } catch (_: Exception) {
            return result(false, "http", 0, errorKind = "config")
        }
        val trimmed = url.trim()
        if (trimmed.isEmpty() || trimmed.length > 2048) {
            return result(false, "http", 0, errorKind = "invalid", profile = profile)
        }
        val parsed = trimmed.toHttpUrlOrNull()
            ?: return result(false, "http", 0, errorKind = "invalid", profile = profile)
        if ((parsed.scheme != "http" && parsed.scheme != "https") ||
            parsed.username.isNotEmpty() || parsed.password.isNotEmpty()
        ) {
            return result(false, "http", 0, errorKind = "invalid", profile = profile)
        }
        val base = OkHttpClient.Builder()
            .callTimeout(TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .connectTimeout(TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .readTimeout(TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
        var client = runCatching { PluginNetworkClients().apply(base, profile) }.getOrElse {
            return result(false, "http", 0, errorKind = "config", profile = profile)
        }
        if (profile?.mode == "cloudflare" && profile.upstreamHost != null && profile.upstreamPort != null) {
            client = client.newBuilder().proxy(
                java.net.Proxy(
                    java.net.Proxy.Type.HTTP,
                    java.net.InetSocketAddress.createUnresolved(profile.upstreamHost, profile.upstreamPort),
                ),
            ).build()
        } else if (profile?.mode == "cloudflare") {
            if (!parsed.isHttps || '.' !in parsed.host || parsed.host.all { it.isDigit() || it == '.' }) {
                return result(false, "http", 0, errorKind = "invalid", profile = profile)
            }
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(TIMEOUT_MS)
            val endpoint = profile?.dohUrl?.trim()?.takeIf { it.isNotEmpty() }?.let {
                it.toHttpUrlOrNull() ?: return result(false, "http", 0, errorKind = "config", profile = profile)
            }
            client = client.newBuilder()
                .proxy(java.net.Proxy.NO_PROXY)
                .dns(if (endpoint == null) CloudflareJsonDns(parsed.host, deadline) else CloudflareJsonDns(parsed.host, deadline, endpoint))
                .build()
        }
        val started = System.nanoTime()
        return try {
            client.newCall(
                Request.Builder().url(parsed).header("Accept", "*/*").get().build(),
            ).execute().use { response ->
                result(true, "http", elapsed(started), status = response.code, profile = profile)
            }
        } catch (error: Exception) {
            result(false, "http", elapsed(started), errorKind = classify(error), profile = profile)
        }
    }

    private fun elapsed(started: Long): Long =
        TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)

    private fun classify(error: Exception): String = when (error) {
        is SocketTimeoutException -> "timeout"
        is UnknownHostException -> "dns"
        is SSLException -> "tls"
        is ConnectException -> "connect"
        else -> {
            val text = error.message.orEmpty().lowercase()
            when {
                "timeout" in text || "timed out" in text -> "timeout"
                "dns" in text || "unable to resolve" in text -> "dns"
                "certificate" in text || "tls" in text -> "tls"
                "connect" in text -> "connect"
                else -> "other"
            }
        }
    }

    private fun result(
        ok: Boolean,
        kind: String,
        durationMs: Long,
        errorKind: String? = null,
        status: Int? = null,
        addressCount: Int? = null,
        profile: PluginNetworkProfile? = null,
    ): String = buildJsonObject {
        put("ok", ok)
        put("kind", kind)
        put("durationMs", durationMs)
        if (errorKind != null) put("errorKind", errorKind)
        if (status != null) put("status", status)
        if (addressCount != null) put("addressCount", addressCount)
        if (profile != null) {
            put("profileId", profile.id)
            put("profileRevision", profile.revision)
            put("mode", profile.mode)
        }
    }.toString()
}
