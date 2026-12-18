package com.lifeboard.app.web

import android.content.Context
import androidx.webkit.WebViewFeature
import com.lifeboard.server.platform.AndroidSettingsStore
import com.lifeboard.shared.plugin.js.selectPluginNetworkProfile
import java.security.MessageDigest

/** 传给沉浸页控制器的浏览环境参数；profile 决定 WebView 数据目录。 */
data class SurfaceLaunchOptions(
    val proxyMode: String = "system",
    val proxyHost: String? = null,
    val proxyPort: Int? = null,
    val profileName: String = "default",
    val dohEndpoint: String? = null,
    val echQueryName: String? = null,
    val echDomains: List<String> = emptyList(),
    /** 页面回到首页后连续两次返回时的动作：minimize（默认）/ close */
    val backBehavior: String = "minimize",
)

object SurfaceNetworkOptions {
    /**
     * 解析插件在 Android 外站沉浸页的有效浏览环境。非法配置返回失败，
     * 不静默回退到旧路线；直连/手动代理/ECH 要求当前 WebView 支持 PROXY_OVERRIDE。
     * ECH 的每设备 CA 由 WebView 证书错误回调校验，无需安装到系统用户凭据。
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
            val backBehavior = readBackBehavior(store, pluginId)
            val options = when (selected?.mode) {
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
                "ech" -> {
                    require(WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
                        "当前 WebView 不支持独立代理设置"
                    }
                    val dohUrl = selected.dohUrl?.trim()?.takeIf { it.isNotEmpty() }
                        ?: error("ECH 网络方案需要配置 DoH 地址")
                    val domains = com.lifeboard.server.plugin.js.JsPluginLoader
                        .httpAllowlistOf(context, pluginId)
                        .map { it.trim().removePrefix("*.").trimEnd('.').lowercase() }
                        .filter { it.isNotEmpty() }
                        .distinct()
                    require(domains.isNotEmpty()) {
                        "插件 manifest 没有可用的 httpAllowlist 域名，无法应用 ECH"
                    }
                    SurfaceLaunchOptions(
                        proxyMode = "ech",
                        profileName = profileName,
                        dohEndpoint = dohUrl,
                        echQueryName = selected.echQueryName,
                        echDomains = domains,
                    )
                }
                else -> error("不支持的插件网络方案")
            }
            options.copy(backBehavior = backBehavior)
        }

    /** 读取插件沉浸页配置里的返回手势行为；缺省或损坏时按最小化处理。 */
    private fun readBackBehavior(
        store: AndroidSettingsStore,
        pluginId: String,
    ): String {
        val key = "surface.config.$pluginId"
        val raw = runCatching { if (store.contains(key)) store.getString(key) else null }
            .getOrNull()
            ?: return "minimize"
        return runCatching {
            org.json.JSONObject(raw).optString("backBehavior", "minimize")
        }.getOrNull()?.takeIf { it == "close" } ?: "minimize"
    }

    /** 目录名只保留哈希前缀，避免把插件身份直接写进文件路径。 */
    private fun profileName(pluginId: String, instanceId: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest((pluginId + "\u0000" + instanceId).toByteArray(Charsets.UTF_8))
        return "s" + digest.take(20).joinToString("") { "%02x".format(it) }
    }
}
