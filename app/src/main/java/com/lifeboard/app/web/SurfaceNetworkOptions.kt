package com.lifeboard.app.web

import android.content.Context
import android.content.Intent
import androidx.webkit.WebViewFeature
import com.lifeboard.server.platform.AndroidSettingsStore
import com.lifeboard.shared.plugin.js.selectPluginNetworkProfile
import java.security.MessageDigest

/** 传给外站沉浸页 Intent 的浏览环境参数；profile 决定 WebView 数据目录。 */
data class SurfaceLaunchOptions(
    val proxyMode: String = "system",
    val proxyHost: String? = null,
    val proxyPort: Int? = null,
    val profileName: String = "default",
    val skinOrigin: String? = null,
    val skinScript: String? = null,
    val skinStyle: String? = null,
    val dohEndpoint: String? = null,
    val upstreamHost: String? = null,
    val upstreamPort: Int? = null,
) {
    fun writeTo(intent: Intent) {
        intent.putExtra(EXTRA_PROXY_MODE, proxyMode)
        intent.putExtra(EXTRA_PROXY_HOST, proxyHost)
        intent.putExtra(EXTRA_PROXY_PORT, proxyPort ?: 0)
        intent.putExtra(EXTRA_PROFILE_NAME, profileName)
        intent.putExtra(EXTRA_SKIN_ORIGIN, skinOrigin)
        intent.putExtra(EXTRA_SKIN_SCRIPT, skinScript)
        intent.putExtra(EXTRA_SKIN_STYLE, skinStyle)
        intent.putExtra(EXTRA_DOH_ENDPOINT, dohEndpoint)
        intent.putExtra(EXTRA_UPSTREAM_HOST, upstreamHost)
        upstreamPort?.let { intent.putExtra(EXTRA_UPSTREAM_PORT, it) }
    }

    companion object {
        const val EXTRA_PROXY_MODE = "site.proxyMode"
        const val EXTRA_PROXY_HOST = "site.proxyHost"
        const val EXTRA_PROXY_PORT = "site.proxyPort"
        const val EXTRA_PROFILE_NAME = "site.profileName"
        const val EXTRA_SKIN_ORIGIN = "site.skinOrigin"
        const val EXTRA_SKIN_SCRIPT = "site.skinScript"
        const val EXTRA_SKIN_STYLE = "site.skinStyle"
        const val EXTRA_DOH_ENDPOINT = "site.dohEndpoint"
        const val EXTRA_UPSTREAM_HOST = "site.upstreamHost"
        const val EXTRA_UPSTREAM_PORT = "site.upstreamPort"

        fun fromIntent(intent: Intent): SurfaceLaunchOptions = SurfaceLaunchOptions(
            proxyMode = intent.getStringExtra(EXTRA_PROXY_MODE) ?: "system",
            proxyHost = intent.getStringExtra(EXTRA_PROXY_HOST),
            proxyPort = intent.getIntExtra(EXTRA_PROXY_PORT, 0).takeIf { it > 0 },
            profileName = intent.getStringExtra(EXTRA_PROFILE_NAME) ?: "default",
            skinOrigin = intent.getStringExtra(EXTRA_SKIN_ORIGIN),
            skinScript = intent.getStringExtra(EXTRA_SKIN_SCRIPT),
            skinStyle = intent.getStringExtra(EXTRA_SKIN_STYLE),
            dohEndpoint = intent.getStringExtra(EXTRA_DOH_ENDPOINT),
            upstreamHost = intent.getStringExtra(EXTRA_UPSTREAM_HOST),
            upstreamPort = intent.getIntExtra(EXTRA_UPSTREAM_PORT, 0).takeIf { it > 0 },
        )
    }
}

object SurfaceNetworkOptions {
    /**
     * 解析插件在 Android 外站沉浸页的有效浏览环境。cloudflare 与非法配置返回失败，
     * 不静默回退到旧路线；直连/手动代理要求当前 WebView 支持 PROXY_OVERRIDE。
     */
    fun forPlugin(context: Context, pluginId: String, instanceId: String): Result<SurfaceLaunchOptions> =
        runCatching {
            val store = AndroidSettingsStore(context)
            val key = "pluginNetworkProfiles"
            val raw = if (store.contains(key)) store.getString(key) else null
            val selected = if (!store.getBoolean("pluginNetworkSurfaceEnabled", true)) {
                null
            } else try {
                selectPluginNetworkProfile(raw, pluginId)
            } catch (_: Exception) {
                error("插件网络方案配置无效，请检查网络设置")
            }
            val profileName = profileName(pluginId, instanceId)
            when (selected?.mode) {
                null, "legacy", "system" -> SurfaceLaunchOptions(
                    proxyMode = "system",
                    profileName = profileName,
                )
                "direct" -> {
                    require(WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
                        "当前 WebView 不支持独立代理设置"
                    }
                    SurfaceLaunchOptions(proxyMode = "direct", profileName = profileName)
                }
                "manual" -> {
                    require(WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
                        "当前 WebView 不支持独立代理设置"
                    }
                    SurfaceLaunchOptions(
                        proxyMode = "manual",
                        proxyHost = requireNotNull(selected.host) { "网络方案缺少代理主机" },
                        proxyPort = requireNotNull(selected.port) { "网络方案缺少代理端口" },
                        profileName = profileName,
                    )
                }
                "cloudflare" -> {
                    require(WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
                        "当前 WebView 不支持独立代理设置"
                    }
                    SurfaceLaunchOptions(
                        proxyMode = "cloudflare",
                        profileName = profileName,
                        dohEndpoint = selected.dohUrl,
                        upstreamHost = selected.upstreamHost,
                        upstreamPort = selected.upstreamPort,
                    )
                }
                else -> error("不支持的插件网络方案")
            }
        }

    /** 目录名只保留哈希前缀，避免把插件身份直接写进文件路径。 */
    private fun profileName(pluginId: String, instanceId: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest((pluginId + "\u0000" + instanceId).toByteArray(Charsets.UTF_8))
        return "s" + digest.take(20).joinToString("") { "%02x".format(it) }
    }
}
