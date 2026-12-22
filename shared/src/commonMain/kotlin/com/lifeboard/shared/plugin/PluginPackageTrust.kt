package com.lifeboard.shared.plugin

/**
 * v26 插件包信任判定端口（DB 实现位于 `SqldelightPluginPackageStore`）。
 *
 * 插件加载器在解析 package 后调用：必须同时匹配 active 版本的
 * contentHash 与 manifestDigest 才视为已信任；只改 manifest 需重新确认。
 */
interface PluginPackageTrustProvider {
    fun evaluateIncoming(
        pluginId: String,
        contentHash: String,
        manifestDigest: String,
        versionCode: Long,
    ): TrustVerdict
}
