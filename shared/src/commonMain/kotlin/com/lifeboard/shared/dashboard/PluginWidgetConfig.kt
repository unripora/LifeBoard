package com.lifeboard.shared.dashboard

import com.lifeboard.plugin.api.WidgetSize
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * 一张插件卡片的配置，存在 `dashboard_card.configJson` 里。
 *
 * 宿主不缓存插件 UI：渲染时重新调用插件的 `detailUi`，按 [widgetId]
 * 找到对应子树。这样插件升级后，页签里的卡片自动用新界面，不需要迁移。
 *
 * @property pluginId 插件包 id
 * @property widgetId 插件在 `ColumnNode.widget.id` 里声明的稳定标识
 * @property size 添加时的宽度档位；插件后续改小/改大只影响新添加的卡，
 *   已有卡片保留用户看到的样子
 */
data class PluginWidgetConfig(
    val pluginId: String,
    val widgetId: String,
    val size: WidgetSize = WidgetSize.SMALL,
)

/** [PluginWidgetConfig] 与 `configJson` 的互转。字段缺失或 JSON 损坏时返回 null */
object PluginWidgetCodec {

    fun encode(config: PluginWidgetConfig): String = buildJsonObject {
        put("pluginId", config.pluginId)
        put("widgetId", config.widgetId)
        put("size", if (config.size == WidgetSize.LARGE) "large" else "small")
    }.toString()

    fun decode(raw: String?): PluginWidgetConfig? {
        if (raw.isNullOrBlank()) return null
        return runCatching {
            val obj = Json.parseToJsonElement(raw).jsonObject
            val pluginId = obj["pluginId"]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() }
                ?: return@runCatching null
            val widgetId = obj["widgetId"]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() }
                ?: return@runCatching null
            val size = if (obj["size"]?.jsonPrimitive?.content == "large") {
                WidgetSize.LARGE
            } else {
                WidgetSize.SMALL
            }
            PluginWidgetConfig(pluginId = pluginId, widgetId = widgetId, size = size)
        }.getOrNull()
    }
}
