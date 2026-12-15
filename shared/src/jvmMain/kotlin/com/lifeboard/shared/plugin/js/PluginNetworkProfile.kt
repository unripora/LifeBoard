package com.lifeboard.shared.plugin.js

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import java.net.InetSocketAddress
import java.net.Proxy

/** 一次 HTTP 操作持有不可变快照，重试期间不重新读取设置。 */
internal data class PluginNetworkProfile(
    val id: String,
    val revision: Int,
    val mode: String,
    val host: String? = null,
    val port: Int? = null,
    val dohUrl: String? = null,
    val echQueryName: String? = null,
) {
    companion object {
        /** 旧 `cloudflare` 方案迁移为 `ech` 时补齐的公共 ECH 入口，与 Rust/TS 保持一致。 */
        private const val MIGRATED_ECH_QUERY_NAME = "cloudflare-ech.com"
        private val label = Regex("[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?")
        private val numericSuffix = Regex("[0-9]+|0[xX][0-9A-Fa-f]*")
        private fun validDohUrl(raw: String): Boolean {
            if (raw.length > 2048) return false
            val url = raw.toHttpUrlOrNull() ?: return false
            return url.isHttps && url.username.isEmpty() && url.password.isEmpty()
        }

        private fun validHost(host: String): Boolean {
            if (host.length !in 1..253) return false
            val parts = host.split('.')
            if (host.all { it in '0'..'9' || it == '.' }) {
                return parts.size == 4 && parts.all {
                    val n = it.toIntOrNull()
                    n != null && n in 0..255 && n.toString() == it
                }
            }
            // URL 解析器可能把数字结尾的域名当成非标准 IPv4，三端统一拒绝。
            return !numericSuffix.matches(parts.last()) && parts.all(label::matches)
        }

        private fun validEchQueryName(name: String): Boolean {
            if (!name.contains('.') || name.all { it in '0'..'9' || it == '.' }) return false
            return validHost(name)
        }

        private fun JsonElement?.text(): String {
            require(this is JsonPrimitive && isString && content.isNotBlank())
            return content
        }

        private fun JsonElement?.number(): Int {
            require(this is JsonPrimitive && !isString)
            return content.toInt()
        }

        /** 未设置返回 null。已设置却有错时抛出，不能把损坏的绑定当作用户主动选择直连。 */
        fun select(raw: String?, pluginId: String): PluginNetworkProfile? {
            if (raw == null) return null
            val root = Json.parseToJsonElement(raw).jsonObject
            require(root["schema"].number() == 1)
            val profiles = mutableMapOf<String, PluginNetworkProfile>()
            val names = mutableSetOf<String>()
            for (entry in root.getValue("profiles").jsonArray) {
                val obj = entry.jsonObject
                val id = obj["id"].text()
                val revision = obj["revision"].number()
                require(id !in profiles && revision > 0)
                require(names.add(obj["name"].text().trim()))
                val rawMode = obj["mode"].text()
                // 旧 `cloudflare` 与 `ech` 等价：迁移模式名并补齐公共 ECH 入口。
                val mode = if (rawMode == "cloudflare") "ech" else rawMode
                val dohUrl = obj["dohUrl"]?.takeUnless { it == JsonNull }?.let { element ->
                    require(element is JsonPrimitive && element.isString)
                    element.content.trim().takeIf { it.isNotEmpty() }
                }
                val echQueryNameRaw = obj["echQueryName"]?.takeUnless { it == JsonNull }
                val echQueryName = echQueryNameRaw?.let { element ->
                    require(element is JsonPrimitive && element.isString)
                    element.content.trim()
                }?.let { name ->
                    require(validEchQueryName(name))
                    name
                } ?: if (rawMode == "cloudflare") MIGRATED_ECH_QUERY_NAME else null
                profiles[id] = when (mode) {
                    "manual" -> {
                        require(dohUrl == null && echQueryNameRaw == null)
                        val host = obj["host"].text()
                        val port = obj["port"].number()
                        require(validHost(host) && port in 1..65535)
                        PluginNetworkProfile(id, revision, mode, host, port)
                    }
                    "legacy", "system", "direct" -> {
                        require(dohUrl == null && echQueryNameRaw == null)
                        PluginNetworkProfile(id, revision, mode)
                    }
                    "ech" -> {
                        require(dohUrl == null || validDohUrl(dohUrl))
                        PluginNetworkProfile(id, revision, mode, dohUrl = dohUrl, echQueryName = echQueryName)
                    }
                    else -> error("不支持的网络方案")
                }
            }
            val defaultId = root.getValue("defaultId").takeUnless { it == JsonNull }?.text()
            require(defaultId == null || defaultId in profiles)
            val bindings = root.getValue("bindings").jsonObject
            bindings.forEach { (key, value) -> require(key.isNotBlank() && value.text() in profiles) }
            return profiles[bindings[pluginId]?.text() ?: defaultId ?: return null]
        }
    }
}

/** 每个插件桥仅保留当前版本的连接池。换版时释放空闲连接，不中断仍在执行的请求。 */
internal class PluginNetworkClients {
    private var current: PluginNetworkProfile? = null
    private var pool: ConnectionPool? = null

    @Synchronized
    fun apply(base: OkHttpClient, profile: PluginNetworkProfile?): OkHttpClient {
        if (profile != current) {
            pool?.evictAll()
            pool = null
            current = profile
        }
        if (profile == null) return base
        val builder = base.newBuilder()
        when (profile.mode) {
            "direct", "ech" -> builder.proxy(Proxy.NO_PROXY)
            "manual" -> builder.proxy(Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved(
                requireNotNull(profile.host), requireNotNull(profile.port),
            )))
            "system" -> builder.proxy(null).proxySelector(java.net.ProxySelector.getDefault())
            "legacy" -> Unit
            else -> error("不支持的网络方案")
        }
        builder.connectionPool(pool ?: ConnectionPool().also { pool = it })
        return builder.build()
    }
}
