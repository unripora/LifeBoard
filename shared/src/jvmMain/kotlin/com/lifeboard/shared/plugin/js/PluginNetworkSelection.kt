package com.lifeboard.shared.plugin.js

/** 宿主壳可读取的已选网络方案摘要；null 表示未启用新方案。 */
class PluginNetworkSelection internal constructor(
    val id: String,
    val revision: Int,
    val mode: String,
    val host: String?,
    val port: Int?,
    val dohUrl: String?,
    val upstreamHost: String?,
    val upstreamPort: Int?,
)

/**
 * 按插件身份解析当前生效的网络方案，供沉浸页等宿主入口在启动前判断能力边界。
 * 配置损坏时抛出异常，调用方不得把它降级成直连或旧逻辑。
 */
fun selectPluginNetworkProfile(raw: String?, pluginId: String): PluginNetworkSelection? {
    val profile = PluginNetworkProfile.select(raw, pluginId) ?: return null
    return PluginNetworkSelection(
        profile.id, profile.revision, profile.mode, profile.host, profile.port, profile.dohUrl,
        profile.upstreamHost, profile.upstreamPort,
    )
}
