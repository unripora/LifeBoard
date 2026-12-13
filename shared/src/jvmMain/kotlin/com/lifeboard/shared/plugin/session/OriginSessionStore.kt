package com.lifeboard.shared.plugin.session

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.concurrent.ConcurrentHashMap

/**
 * 某个 origin 上的一次「已过盾」会话。
 *
 * @param cookie 可用于请求该 origin 的 Cookie 头原文（通常是 `cf_clearance=...`）
 * @param userAgent 拿到这份 clearance 时使用的 User-Agent，必须随 cookie 一起回放，
 *   否则服务端会认为凭证与客户端不匹配而再次挑战
 * @param updatedAtMs 写入时间（毫秒），便于后续做过期判断或日志排查
 */
data class OriginSession(
    val cookie: String,
    val userAgent: String,
    val updatedAtMs: Long,
)

/**
 * 按 origin 保存的 Cloudflare clearance 会话存储（**仅内存，不落盘**）。
 *
 * ## 为什么不落盘
 *
 * `cf_clearance` 是短期凭证，且与 UA、IP 强绑定；把它持久化只会让下次启动时
 * 拿一份大概率已失效的凭证去请求，反而多一次失败往返。进程重启后重新过盾即可。
 *
 * ## 隔离
 *
 * 数据按 origin 存；[scopeKey] 只作命名用途，用于日志/调试时区分是哪个插件实例
 * 持有的存储，避免多插件日志串味。真正的隔离靠每个插件实例持有各自的存储实例。
 *
 * ## 线程安全
 *
 * 用 [ConcurrentHashMap]：写入发生在过盾回调线程，读取发生在请求构造线程，
 * 两者不是同一个线程。
 */
class OriginSessionStore(
    /** 仅用于标识本存储归属（日志排查），不参与键计算 */
    val scopeKey: String,
) {
    private val sessions = ConcurrentHashMap<String, OriginSession>()

    /** 取某个 origin 的会话；无则返回 null */
    fun get(origin: String): OriginSession? = sessions[origin]

    /** 记录/覆盖某个 origin 的会话（时间戳取当前时刻） */
    fun put(origin: String, cookie: String, userAgent: String) {
        if (origin.isBlank() || cookie.isBlank()) return
        sessions[origin] = OriginSession(
            cookie = cookie,
            userAgent = userAgent,
            updatedAtMs = System.currentTimeMillis(),
        )
    }

    /** 移除某个 origin 的会话（例如确认已失效时） */
    fun remove(origin: String) {
        sessions.remove(origin)
    }

    /**
     * 解析 URL 的 origin：`scheme://host[:port]`，默认端口归一化为不带端口。
     *
     * 归一化是必须的：`https://a.example` 与 `https://a.example:443` 指向同一个
     * 站点，若按原样存就会分裂成两份 clearance，过盾一次却只对其中一种写法生效。
     *
     * 非 http/https 或无法解析时返回 null。
     */
    fun originOf(url: String): String? {
        val parsed = url.toHttpUrlOrNull() ?: return null
        val scheme = parsed.scheme.lowercase()
        val defaultPort = if (scheme == "https") 443 else 80
        // IPv6 主机在 HttpUrl 里不带方括号，拼回 origin 时必须补上
        val host = if (parsed.host.contains(':')) "[${parsed.host}]" else parsed.host
        return if (parsed.port == defaultPort) {
            "$scheme://$host"
        } else {
            "$scheme://$host:${parsed.port}"
        }
    }
}
