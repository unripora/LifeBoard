package com.lifeboard.shared.proxy

import kotlinx.serialization.Serializable

/**
 * 本地代理端口的数据形状（M7b）。
 *
 * 这些 DTO 只在 `jvmMain` 使用：代理服务本身依赖 JVM 的 socket，Android 与
 * 桌面共用同一份实现，但 `commonMain` 的业务层不需要知道端口的存在。
 */

/** 代理的持久化配置；也是 `configure` 之后的返回值来源 */
@Serializable
data class ProxyConfig(
    val enabled: Boolean = false,
    val host: String = DEFAULT_HOST,
    /** 0 表示随机分配 */
    val port: Int = 0,
    /** 绑定 0.0.0.0 的二次确认标记；切回 127.0.0.1 时重置 */
    val remoteConfirmed: Boolean = false,
    /** 可选来源 IP 白名单，仅对 0.0.0.0 生效 */
    val ipAllowlist: List<String> = emptyList(),
) {
    companion object {
        const val DEFAULT_HOST = "127.0.0.1"
        const val REMOTE_HOST = "0.0.0.0"
    }
}

/** `plugin.proxy.configure` 的入参 */
@Serializable
data class PluginProxyConfigureRequest(
    val enabled: Boolean,
    val host: String? = null,
    val port: Int? = null,
    val remoteConfirmed: Boolean = false,
    val ipAllowlist: List<String>? = null,
)

/** `plugin.proxy.status` 的返回 */
@Serializable
data class PluginProxyStatusDto(
    val available: Boolean,
    val enabled: Boolean,
    val running: Boolean,
    val host: String,
    /** 配置里的端口；0 表示随机 */
    val port: Int,
    /** 实际监听端口，未运行时为 0 */
    val actualPort: Int,
    /** 供插件直接拼接 `/fetch` 的基地址，未运行时为 null */
    val baseUrl: String?,
    val remote: Boolean,
    val remoteConfirmed: Boolean,
    val requiresConfirmation: Boolean = false,
    val ipAllowlist: List<String> = emptyList(),
    val message: String? = null,
) {
    companion object {
        /** 代理未装配（纯测试环境、或壳层没有构造它）时的安全默认值 */
        fun unavailable(message: String? = "插件代理未装配"): PluginProxyStatusDto =
            PluginProxyStatusDto(
                available = false,
                enabled = false,
                running = false,
                host = ProxyConfig.DEFAULT_HOST,
                port = 0,
                actualPort = 0,
                baseUrl = null,
                remote = false,
                remoteConfirmed = false,
                message = message,
            )
    }
}

/** `plugin.proxy.token` 的返回；token 只按插件单个返回，不在状态里批量暴露 */
@Serializable
data class PluginProxyTokenDto(
    val pluginId: String,
    val token: String,
)

/** 一条出站请求的审计记录 */
@Serializable
data class PluginProxyAuditEntryDto(
    val time: Long,
    val pluginId: String,
    val method: String,
    val url: String,
    val status: Int,
    val ok: Boolean,
    val error: String? = null,
)

/** `plugin.proxy.allowlist` 的返回：manifest 原值 + 覆盖值 + 生效值 */
@Serializable
data class PluginProxyAllowlistDto(
    val pluginId: String,
    val manifest: List<String>,
    val override: List<String>?,
    val effective: List<String>,
    val overridden: Boolean,
)

/** 内部审计条目；与 DTO 同构，序列化与否不影响环形缓冲 */
data class ProxyAuditEntry(
    val time: Long,
    val pluginId: String,
    val method: String,
    val url: String,
    val status: Int,
    val ok: Boolean,
    val error: String?,
) {
    fun toDto(): PluginProxyAuditEntryDto = PluginProxyAuditEntryDto(
        time = time,
        pluginId = pluginId,
        method = method,
        url = url,
        status = status,
        ok = ok,
        error = error,
    )
}
