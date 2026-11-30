package com.lifeboard.shared.bridge

import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.service.CardAddResultDto
import com.lifeboard.shared.service.ChartCardDataDto
import com.lifeboard.shared.service.ChartSourceDto
import com.lifeboard.shared.service.MetricSourceDto
import com.lifeboard.shared.service.PanelListDto
import com.lifeboard.shared.service.PanelOverviewDto
import com.lifeboard.shared.service.PluginWidgetDto
import com.lifeboard.shared.service.RuleGroupDto
import com.lifeboard.shared.service.TaskDto
import com.lifeboard.shared.service.TaskMarkResultDto
import com.lifeboard.shared.service.TaskReevaluateResultDto
import com.lifeboard.shared.service.TaskSourceDto
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * `panel.*` 与 `panel.task.*` 的桥方法注册（从 `ApplicationBridge` 拆出）。
 *
 * 只是「解码参数 → 调服务 → 编码结果」，不含业务判断；
 * 与另一侧 `ApplicationServices` 的分工见 [ApplicationBridge] 的类注释。
 */
internal fun BridgeDispatcher.registerPanelMethods(services: ApplicationServices) {
    register(BridgeContract.PANEL_LIST) {
        BridgeJson.encodeToJsonElement(PanelListDto.serializer(), services.panelList())
    }

    register(BridgeContract.PANEL_OVERVIEW) { params ->
        BridgeJson.encodeToJsonElement(
            PanelOverviewDto.serializer(),
            services.panelOverview(params.requireString("tabId")),
        )
    }

    register(BridgeContract.PANEL_METRIC_SOURCES) {
        BridgeJson.encodeToJsonElement(
            ListSerializer(MetricSourceDto.serializer()),
            services.metricSources(),
        )
    }

    register(BridgeContract.PANEL_TAB_CREATE) { params ->
        val tabId = services.createTab(params.requireString("name"))
            ?: throw BridgeParamException("页签名不能为空且不超过 20 个字符")
        buildJsonObject { put("tabId", tabId) }
    }

    register(BridgeContract.PANEL_TAB_RENAME) { params ->
        JsonPrimitive(
            services.renameTab(
                tabId = params.requireString("tabId"),
                name = params.requireString("name"),
            ),
        )
    }

    register(BridgeContract.PANEL_TAB_DELETE) { params ->
        JsonPrimitive(services.deleteTab(params.requireString("tabId")))
    }

    register(BridgeContract.PANEL_TAB_MOVE) { params ->
        JsonPrimitive(
            services.moveTab(
                tabId = params.requireString("tabId"),
                to = params.requireInt("to"),
            ),
        )
    }

    register(BridgeContract.PANEL_TAB_ENABLED) { params ->
        JsonPrimitive(
            services.setTabEnabled(
                tabId = params.requireString("tabId"),
                enabled = params.requireBoolean("enabled"),
            ),
        )
    }

    register(BridgeContract.PANEL_TAB_RESTORE) {
        JsonPrimitive(services.restoreTabs())
    }

    register(BridgeContract.PANEL_CARD_ADD) { params ->
        BridgeJson.encodeToJsonElement(
            CardAddResultDto.serializer(),
            services.addCard(
                tabId = params.requireString("tabId"),
                type = params.requireString("type"),
                sourceKey = params.optionalString("sourceKey"),
                metricKey = params.optionalString("metricKey"),
                configJson = params.optionalString("configJson"),
            ),
        )
    }

    register(BridgeContract.PANEL_CARD_DELETE) { params ->
        JsonPrimitive(
            services.deleteCard(
                tabId = params.requireString("tabId"),
                cardId = params.requireString("cardId"),
            ),
        )
    }

    register(BridgeContract.PANEL_CARD_ENABLED) { params ->
        JsonPrimitive(
            services.setCardEnabled(
                cardId = params.requireString("cardId"),
                enabled = params.requireBoolean("enabled"),
            ),
        )
    }

    register(BridgeContract.PANEL_CARD_MOVE) { params ->
        JsonPrimitive(
            services.moveCard(
                tabId = params.requireString("tabId"),
                cardId = params.requireString("cardId"),
                to = params.requireInt("to"),
            ),
        )
    }

    register(BridgeContract.PANEL_CARD_MOVE_TAB) { params ->
        JsonPrimitive(
            services.moveCardToTab(
                cardId = params.requireString("cardId"),
                fromTabId = params.requireString("fromTabId"),
                toTabId = params.requireString("toTabId"),
            ),
        )
    }

    register(BridgeContract.PANEL_CARD_CONFIG) { params ->
        JsonPrimitive(
            services.updateCardConfig(
                tabId = params.requireString("tabId"),
                cardId = params.requireString("cardId"),
                configJson = params.requireString("configJson"),
            ),
        )
    }

    register(BridgeContract.PANEL_CARD_REBIND) { params ->
        JsonPrimitive(
            services.rebindMetricCard(
                tabId = params.requireString("tabId"),
                cardId = params.requireString("cardId"),
                sourceKey = params.requireString("sourceKey"),
                metricKey = params.optionalString("metricKey"),
            ),
        )
    }

    register(BridgeContract.PANEL_TASK_GET) { params ->
        val dto = services.taskGet(params.requireLong("taskId"))
            ?: throw BridgeParamException("任务不存在")
        BridgeJson.encodeToJsonElement(TaskDto.serializer(), dto)
    }

    register(BridgeContract.PANEL_TASK_SAVE) { params ->
        val task = runCatching {
            BridgeJson.decodeFromJsonElement(TaskDto.serializer(), params.requireObject("task"))
        }.getOrElse {
            throw BridgeParamException("任务参数不合法：${it.message ?: "无法解析"}")
        }
        val result = services.taskSave(task)
        val taskId = result.taskId
        if (!result.ok || taskId == null) {
            throw BridgeParamException(result.message ?: "保存失败")
        }
        buildJsonObject { put("taskId", taskId) }
    }

    register(BridgeContract.PANEL_TASK_DELETE) { params ->
        JsonPrimitive(services.taskDelete(params.requireLong("taskId")))
    }

    register(BridgeContract.PANEL_TASK_ENABLED) { params ->
        JsonPrimitive(
            services.taskSetEnabled(
                taskId = params.requireLong("taskId"),
                enabled = params.requireBoolean("enabled"),
            ),
        )
    }

    register(BridgeContract.PANEL_TASK_MARK_DONE) { params ->
        BridgeJson.encodeToJsonElement(
            TaskMarkResultDto.serializer(),
            services.taskMarkDone(params.requireLong("taskId")),
        )
    }

    register(BridgeContract.PANEL_TASK_REEVALUATE) {
        BridgeJson.encodeToJsonElement(
            TaskReevaluateResultDto.serializer(),
            services.taskReevaluate(),
        )
    }

    register(BridgeContract.PANEL_TASK_SOURCES) {
        BridgeJson.encodeToJsonElement(
            ListSerializer(TaskSourceDto.serializer()),
            services.taskSources(),
        )
    }

    register(BridgeContract.PANEL_RULE_LIST) {
        BridgeJson.encodeToJsonElement(
            ListSerializer(RuleGroupDto.serializer()),
            services.ruleGroups(),
        )
    }

    register(BridgeContract.PANEL_CHART_DATA) { params ->
        BridgeJson.encodeToJsonElement(
            MapSerializer(String.serializer(), ChartCardDataDto.serializer()),
            services.chartData(params.requireString("tabId")),
        )
    }

    register(BridgeContract.PANEL_CHART_SOURCES) {
        BridgeJson.encodeToJsonElement(
            ListSerializer(ChartSourceDto.serializer()),
            services.chartSources(),
        )
    }

    register(BridgeContract.PANEL_WIDGET_LIST) {
        BridgeJson.encodeToJsonElement(
            ListSerializer(PluginWidgetDto.serializer()),
            services.widgetList(),
        )
    }

    register(BridgeContract.PANEL_WIDGET_TREE) { params ->
        val root = services.widgetTree(
            pluginId = params.requireString("pluginId"),
            widgetId = params.requireString("widgetId"),
        )
        // 统一包一层：root 为 null 表示插件缺失或已移除该卡片，
        // 前端据此显示降级文案，而不是把 null 当成请求失败
        buildJsonObject { put("root", PluginNodeJson.encode(root) ?: JsonNull) }
    }
}
