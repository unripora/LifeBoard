package com.lifeboard.shared.plugin.web

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * Surface 页面地址的统一校验（Kotlin 回滚路径）。
 *
 * 规则与 Rust `services::plugin_page::validate_surface_url` 保持一致：
 * 接受本机/私网 http(s)，也接受插件 manifest `httpAllowlist` 显式声明的公网域名；
 * 拒绝用户名密码、拒绝宿主自身 origin。
 * 两端规则不一致会出现「同一个地址在默认 Rust Core 能打开、切回 Kotlin 桥就被拒」。
 */
object PluginWebUrl {

    /** 地址长度上限，与 manifest 校验口径一致 */
    private const val MAX_URL_CHARS = 512

    /** 宿主保留 origin（桌面自定义协议与 Android 资源域） */
    private val HOST_ORIGINS: List<HttpUrl> = listOfNotNull(
        "http://127.0.0.1:18412".toHttpUrlOrNull(),
        "https://appassets.lifeboard.local".toHttpUrlOrNull(),
        "http://tauri.localhost".toHttpUrlOrNull(),
        "https://tauri.localhost".toHttpUrlOrNull(),
    )

    /** 平台显式声明的实际开发 origin；为空表示未声明 */
    private val DECLARED_ORIGIN: HttpUrl? =
        System.getenv("LIFEBOARD_WEB_ORIGIN")?.trim()?.toHttpUrlOrNull()

    /**
     * 校验并返回规范化后的地址；非法返回 null。
     *
     * @param allowlist 插件 manifest 声明的 `httpAllowlist`；公网主机只有命中它才放行，
     *   私网主机不受它影响。条目支持精确域名与 `*.example.com` 子域通配，
     *   语义与 [SharedPluginWebBackend.isHostAllowed] 完全一致。
     *
     * 规范化由 OkHttp `HttpUrl` 完成（主机小写、默认端口省略、IPv6 方括号）。
     */
    fun validate(raw: String, allowlist: List<String> = emptyList()): String? {
        val value = raw.trim()
        if (value.isEmpty() || value.length > MAX_URL_CHARS) return null
        val url = value.toHttpUrlOrNull() ?: return null
        if (url.scheme != "http" && url.scheme != "https") return null
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) return null
        val hostAllowed = isPrivateHost(url.host) ||
            (allowlist.isNotEmpty() && SharedPluginWebBackend.isHostAllowed(url.host, allowlist))
        if (!hostAllowed) return null
        if (isHostOrigin(url)) return null
        return url.toString()
    }

    /** 该地址是否是宿主自身 origin（含平台声明的开发 origin） */
    fun isHostOrigin(url: HttpUrl): Boolean {
        return (HOST_ORIGINS + listOfNotNull(DECLARED_ORIGIN)).any { it.isSameOrigin(url) }
    }

    /**
     * 本机 / 私网主机判定。
     *
     * 刻意不含 169.254.*（链路本地，云上常是元数据端点），与 Rust 端一致。
     */
    fun isPrivateHost(host: String): Boolean {
        val target = host.trim().trimEnd('.').lowercase()
        if (target == "localhost" || target.endsWith(".localhost")) return true
        if (target == "::1") return true
        val v4 = parseIpv4(target) ?: return false
        return v4[0] == 127 ||
            v4[0] == 10 ||
            (v4[0] == 172 && v4[1] in 16..31) ||
            (v4[0] == 192 && v4[1] == 168)
    }

    private fun parseIpv4(host: String): IntArray? {
        val parts = host.split('.')
        if (parts.size != 4) return null
        val values = IntArray(4)
        for ((index, part) in parts.withIndex()) {
            if (part.isEmpty() || part.length > 3) return null
            val value = part.toIntOrNull() ?: return null
            if (value !in 0..255) return null
            values[index] = value
        }
        return values
    }

    private fun HttpUrl.isSameOrigin(other: HttpUrl): Boolean =
        scheme == other.scheme && host == other.host && port == other.port
}
