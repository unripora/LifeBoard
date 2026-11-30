package com.lifeboard.shared.bridge

import com.lifeboard.shared.service.ApplicationServices
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * 插件详情「区块顺序」的读写（S2）。
 *
 * Web 详情页把内容分成固定四块：插件信息 / 全部数据 / 插件自定义 / 操作。
 * 顺序偏好按插件存两份设置：
 * - `plugin.webOrderMode.<id>`：`default` / `custom`
 * - `plugin.webOrder.<id>`：逗号分隔的块 id
 *
 * ## 为什么不复用 Compose 的 `plugin.pageOrder`
 *
 * 那一份把插件节点树拆成了 `plugin:<nodeKey>` 子块，而 Web 首版把
 * 「插件自定义」当成一整块渲染。混用会让两端互相把对方的顺序当成脏数据；
 * 各存一份，切换壳时各自保持自己的顺序。
 */
internal const val WEB_ORDER_MODE_KEY_PREFIX = "plugin.webOrderMode."
internal const val WEB_ORDER_KEY_PREFIX = "plugin.webOrder."

internal fun BridgeDispatcher.registerPluginOrderMethods(services: ApplicationServices) {
    register(BridgeContract.PLUGIN_DETAIL_ORDER_GET) { params ->
        val pluginId = params.requireString("pluginId")
        val mode = services.getSetting(WEB_ORDER_MODE_KEY_PREFIX + pluginId) ?: "default"
        val order = services.getSetting(WEB_ORDER_KEY_PREFIX + pluginId)
            ?.split(',')
            ?.filter { it.isNotBlank() }
            ?: emptyList()
        buildJsonObject {
            put("mode", mode)
            putJsonArray("order") { order.forEach { add(it) } }
        }
    }

    register(BridgeContract.PLUGIN_DETAIL_ORDER_SET) { params ->
        val pluginId = params.requireString("pluginId")
        val mode = params.requireString("mode")
        services.setSetting(WEB_ORDER_MODE_KEY_PREFIX + pluginId, mode)
        params.optionalString("order")?.let {
            services.setSetting(WEB_ORDER_KEY_PREFIX + pluginId, it)
        }
        JsonPrimitive(true)
    }
}
