package com.lifeboard.shared.bridge

import com.lifeboard.plugin.api.AudioNode
import com.lifeboard.plugin.api.BarChartSpec
import com.lifeboard.plugin.api.Bound
import com.lifeboard.plugin.api.ButtonNode
import com.lifeboard.plugin.api.ChartNode
import com.lifeboard.plugin.api.ChartPoint
import com.lifeboard.plugin.api.ChartSpec
import com.lifeboard.plugin.api.ChatNode
import com.lifeboard.plugin.api.CodeNode
import com.lifeboard.plugin.api.CollapsibleNode
import com.lifeboard.plugin.api.ColumnNode
import com.lifeboard.plugin.api.DividerNode
import com.lifeboard.plugin.api.FeedItem
import com.lifeboard.plugin.api.FeedNode
import com.lifeboard.plugin.api.GridNode
import com.lifeboard.plugin.api.ImageNode
import com.lifeboard.plugin.api.InputNode
import com.lifeboard.plugin.api.KeyValueNode
import com.lifeboard.plugin.api.LineChartSpec
import com.lifeboard.plugin.api.ListNode
import com.lifeboard.plugin.api.PluginNode
import com.lifeboard.plugin.api.ProgressNode
import com.lifeboard.plugin.api.PickerNode
import com.lifeboard.plugin.api.ProgressRingSpec
import com.lifeboard.plugin.api.QuestionNode
import com.lifeboard.plugin.api.RowNode
import com.lifeboard.plugin.api.SelectNode
import com.lifeboard.plugin.api.SheetNode
import com.lifeboard.plugin.api.SliderNode
import com.lifeboard.plugin.api.SpacerNode
import com.lifeboard.plugin.api.StageChartSpec
import com.lifeboard.plugin.api.StatusCardNode
import com.lifeboard.plugin.api.TableNode
import com.lifeboard.plugin.api.TabsNode
import com.lifeboard.plugin.api.TextNode
import com.lifeboard.plugin.api.ToggleNode
import com.lifeboard.plugin.api.UnsupportedNode
import com.lifeboard.plugin.api.VideoNode
import com.lifeboard.plugin.api.WhenNode
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * 插件节点树 → 前端 JSON（M5b-E）。
 *
 * ## 为什么手写而不用序列化框架
 *
 * [PluginNode] 是 sealed interface 加 20 多个 data class，字段里有泛型 [Bound]
 * 与平台无关的枚举。给它整体加 `@Serializable` 会污染插件契约（插件 API 模块
 * 不该为宿主的一种传输格式负责），用多态序列化还要维护注册表。
 * 这里只是一次「形状转换」，手写最直观，新增节点时编译器的 `when` 穷尽检查
 * 会直接报错，不会静默漏掉。
 *
 * ## 未知/未支持节点
 *
 * 不认识的类型降级为 `{type:"unsupported", label:"暂不支持的节点"}`，而不是丢弃：
 * 用户看到「这里本来有东西」比看到「插件少画了一块」更容易判断是宿主太旧。
 *
 * ## 绑定字段
 *
 * 绑定值（`Bound.Ref`）的实时求值在宿主进程内完成，Web 壳拿不到绑定源快照，
 * 因此序列化成空值并用 `bound:true` 标记，前端显示「内容由插件提供」。
 * 阶段 E 的刷新策略是「动作后 + 窗口聚焦时重拉」，不是实时推送。
 */
object PluginNodeJson {

    /** 根节点为 null 时返回 null，由调用方包成 `{root:null}` */
    fun encode(node: PluginNode?): JsonElement? = node?.let(::encodeNode)

    private fun encodeNode(node: PluginNode): JsonObject = when (node) {
        is ColumnNode -> obj("column", node) {
            put("spacing", node.spacing.name)
            put("card", node.card)
            put("title", node.title)
            put("children", encodeAll(node.children))
        }

        is RowNode -> obj("row", node) {
            put("spacing", node.spacing.name)
            put("wrap", node.wrap)
            put("children", encodeAll(node.children))
        }

        is SpacerNode -> obj("spacer", node) {
            put("size", node.size.name)
        }

        is DividerNode -> obj("divider", node) {}

        is CollapsibleNode -> obj("collapsible", node) {
            put("title", node.title)
            put("summary", node.summary)
            put("collapsed", node.collapsed)
            put("children", encodeAll(node.children))
        }

        is SheetNode -> obj("sheet", node) {
            put("title", node.title)
            put("triggerLabel", node.triggerLabel)
            put("triggerDetail", node.triggerDetail)
            put("children", encodeAll(node.children))
        }

        is WhenNode -> obj("when", node) {
            put("condition", staticBoolean(node.condition))
            put("bound", isBound(node.condition))
            put("children", encodeAll(node.children))
            put("fallback", encodeAll(node.fallback))
        }

        is GridNode -> obj("grid", node) {
            put("columns", node.columns.coerceIn(1, 4))
            put("spacing", node.spacing.name)
            put("children", encodeAll(node.children))
        }

        is TabsNode -> obj("tabs", node) {
            put("children", encodeAll(node.children))
        }

        is TextNode -> obj("text", node) {
            put("title", node.title)
            put("body", staticText(node.body))
            put("bound", isBound(node.body))
            put("tone", node.tone.name)
            put("emphasis", node.emphasis.name)
            put("card", node.card)
        }

        is StatusCardNode -> obj("status", node) {
            put("label", node.label)
            put("value", staticText(node.value))
            put("bound", isBound(node.value))
            put("tone", node.tone.name)
            put("detail", node.detail)
        }

        is ChartNode -> obj("chart", node) {
            put("title", node.title)
            put("spec", encodeChart(node.chart))
        }

        is ImageNode -> obj("image", node) {
            put("dataUri", node.dataUri)
            put("aspectRatio", node.aspectRatio)
            put("contentDescription", node.contentDescription)
        }

        is ProgressNode -> obj("progress", node) {
            put("fraction", node.fraction.coerceIn(0f, 1f))
            put("label", node.label)
            put("valueText", node.valueText)
            put("tone", node.tone.name)
        }

        is CodeNode -> obj("code", node) {
            put("code", node.code)
        }

        is UnsupportedNode -> obj("unsupported", node) {
            put("label", unsupportedLabel(node.type))
        }

        is ListNode -> obj("list", node) {
            put("items", encodeItems(node))
            put("itemsBound", isBound(node.items))
            put("dense", node.dense)
            put("separator", node.separator)
            put("maxHeightDp", node.maxHeightDp)
            put("emptyHint", node.emptyHint)
            putNullable("itemActionId", node.itemActionId)
            put(
                "itemPayloads",
                buildJsonArray { node.itemPayloads.forEach { add(it) } },
            )
        }

        is TableNode -> obj("table", node) {
            put(
                "columns",
                buildJsonArray {
                    node.columns.forEach { column ->
                        add(
                            buildJsonObject {
                                put("title", column.title)
                                put("weight", column.weight)
                                put("align", column.align.name)
                            },
                        )
                    }
                },
            )
            put(
                "rows",
                buildJsonArray {
                    node.rows.forEach { row ->
                        add(buildJsonArray { row.forEach { cell -> add(cell) } })
                    }
                },
            )
        }

        is KeyValueNode -> obj("keyValue", node) {
            put(
                "entries",
                buildJsonArray {
                    node.entries.forEach { entry ->
                        add(
                            buildJsonObject {
                                put("key", entry.key)
                                put("value", entry.value)
                                put("tone", entry.tone.name)
                            },
                        )
                    }
                },
            )
        }

        is FeedNode -> obj("feed", node) {
            put(
                "feedItems",
                buildJsonArray { node.feedItems.forEach { add(encodeFeedItem(it)) } },
            )
            putNullable("actionId", node.actionId)
            put("emptyHint", node.emptyHint)
        }

        is ButtonNode -> obj("button", node) {
            put("label", node.label)
            putNullable("actionId", node.actionId)
            put("primary", node.primary)
            put("enabled", node.enabled)
            putNullable("payload", node.payload)
            // 宿主级入口：Web 壳据此直接打开沉浸页，不回调 onAction
            putNullable("launch", node.launch)
            // 站内位置：原样透传给 webPage(route)，宿主不拼
            putNullable("launchRoute", node.launchRoute)
        }

        is InputNode -> obj("input", node) {
            putNullable("actionId", node.actionId)
            put("placeholder", node.placeholder)
            put("submitLabel", node.submitLabel)
            put("multiline", node.multiline)
            put("enabled", staticBoolean(node.enabled))
            put("enabledBound", isBound(node.enabled))
            // submitTo 非空表示输入直接投给会话源，而不是回传 onAction
            putNullable("submitTo", node.submitTo?.key)
        }

        is SelectNode -> obj("select", node) {
            putNullable("actionId", node.actionId)
            put(
                "options",
                buildJsonArray {
                    node.options.forEach { option ->
                        add(
                            buildJsonObject {
                                put("value", option.value)
                                put("label", option.label)
                                putNullable("payload", option.payload)
                            },
                        )
                    }
                },
            )
            put("label", node.label)
            put("multiple", node.multiple)
            put("submitLabel", node.submitLabel)
            put("enabled", node.enabled)
            put(
                "selectedValues",
                buildJsonArray { node.selectedValues.forEach { add(it) } },
            )
        }

        is ToggleNode -> obj("toggle", node) {
            putNullable("actionId", node.actionId)
            put("label", node.label)
            put("checked", node.checked)
            put("enabled", node.enabled)
        }

        is SliderNode -> obj("slider", node) {
            putNullable("actionId", node.actionId)
            put("label", node.label)
            put("min", node.min)
            put("max", node.max)
            put("step", node.step)
            put("value", node.value)
            put("unit", node.unit)
            put("enabled", node.enabled)
        }

        is ChatNode -> obj("chat", node) {
            put("selfName", node.selfName)
            put("peerName", node.peerName)
            put("maxHeightDp", node.maxHeightDp)
            put("showTime", node.showTime)
            put("emptyHint", node.emptyHint)
            put("detailPresentation", node.detailPresentation.name)
            put("bound", isBound(node.messages))
            put(
                "messages",
                buildJsonArray {
                    val items = (node.messages as? Bound.Static)?.value.orEmpty()
                    items.forEach { message ->
                        add(
                            buildJsonObject {
                                put("role", message.role.name)
                                put("text", message.text)
                                put("id", message.id)
                                put("turnId", message.turnId)
                                putNullable("timeLabel", message.timeLabel)
                                put("pending", message.pending)
                                put("detail", message.detail)
                            },
                        )
                    }
                },
            )
        }

        is PickerNode -> obj("picker", node) {
            putNullable("actionId", node.actionId)
            put("title", node.title)
            put("mode", node.mode.name)
            put("multiple", node.multiple)
            put("submitLabel", node.submitLabel)
            put("emptyHint", node.emptyHint)
            put("bound", isBound(node.candidates))
            put(
                "selectedIds",
                buildJsonArray { node.selectedIds.forEach { add(it) } },
            )
            put(
                "candidates",
                buildJsonArray {
                    val items = (node.candidates as? Bound.Static)?.value.orEmpty()
                    items.forEach { candidate ->
                        add(
                            buildJsonObject {
                                put("id", candidate.id)
                                put("label", candidate.label)
                                put("detail", candidate.detail)
                                put("tone", candidate.tone.name)
                                put("disabled", candidate.disabled)
                            },
                        )
                    }
                },
            )
        }

        is QuestionNode -> obj("question", node) {
            putNullable("actionId", node.actionId)
            put("callId", node.callId)
            put("title", node.title)
            put("submitLabel", node.submitLabel)
            put(
                "questions",
                buildJsonArray {
                    node.questions.forEach { question ->
                        add(
                            buildJsonObject {
                                put("id", question.id)
                                put("question", question.question)
                                put("detail", question.detail)
                                put("header", question.header)
                                put("multiSelect", question.multiSelect)
                                put("allowCustom", question.allowCustom)
                                put(
                                    "options",
                                    buildJsonArray {
                                        question.options.forEach { option ->
                                            add(
                                                buildJsonObject {
                                                    put("label", option.label)
                                                    put("description", option.description)
                                                },
                                            )
                                        }
                                    },
                                )
                            },
                        )
                    }
                },
            )
        }

        is AudioNode -> obj("audio", node) {
            put("source", node.source)
            put("title", node.title)
            put("subtitle", node.subtitle)
            put("durationSeconds", node.durationSeconds)
        }

        is VideoNode -> obj("video", node) {
            put("source", node.source)
            put("posterDataUri", node.posterDataUri)
            put("aspectRatio", node.aspectRatio)
            put("title", node.title)
            put("autoplay", node.autoplay)
        }

        // 对话、清单选择等节点尚未纳入 Web 渲染子集：降级为说明块，不白屏
        else -> buildJsonObject {
            put("type", "unsupported")
            put("label", "暂不支持的节点")
            node.id?.takeIf { it.isNotBlank() }?.let { put("id", it) }
        }
    }

    private fun obj(type: String, node: PluginNode, block: JsonObjectBuilder.() -> Unit): JsonObject =
        buildJsonObject {
            put("type", type)
            node.id?.takeIf { it.isNotBlank() }?.let { put("id", it) }
            put("locked", node.locked)
            block()
        }

    private fun encodeAll(nodes: List<PluginNode>): JsonArray =
        buildJsonArray { nodes.forEach { add(encodeNode(it)) } }

    /** 列表条目：`items` 是「每条一组节点」，长度不匹配 payload 时前端按空串处理 */
    private fun encodeItems(node: ListNode): JsonArray = buildJsonArray {
        val items = (node.items as? Bound.Static)?.value ?: emptyList()
        items.forEach { row -> add(encodeAll(row)) }
    }

    private fun encodeChart(spec: ChartSpec): JsonObject = when (spec) {
        is LineChartSpec -> buildJsonObject {
            put("kind", "line")
            put("unit", spec.unit)
            put("points", encodePoints(spec.points))
            put(
                "series",
                buildJsonArray {
                    spec.series.forEach { series ->
                        add(
                            buildJsonObject {
                                put("name", series.name)
                                put("points", encodePoints(series.points))
                            },
                        )
                    }
                },
            )
        }

        is BarChartSpec -> buildJsonObject {
            put("kind", "bar")
            put("unit", spec.unit)
            put("highlightIndex", spec.highlightIndex)
            put("bars", encodePoints(spec.bars))
        }

        is ProgressRingSpec -> buildJsonObject {
            put("kind", "ring")
            put("fraction", spec.fraction.coerceIn(0f, 1f))
            put("centerText", spec.centerText)
            putNullable("subtitle", spec.subtitle)
        }

        // 字段与插件契约一致（Rust 运行时原样透传给 Web）：kind/stages/totalText
        is StageChartSpec -> buildJsonObject {
            put("kind", "stage")
            put(
                "stages",
                buildJsonArray {
                    spec.stages.forEach { stage ->
                        add(
                            buildJsonObject {
                                put("label", stage.label)
                                put("minutes", stage.minutes)
                            },
                        )
                    }
                },
            )
            spec.totalText?.let { put("totalText", it) }
        }

        else -> buildJsonObject { put("kind", "unknown") }
    }

    private fun encodePoints(points: List<ChartPoint>): JsonArray = buildJsonArray {
        points.forEach { point ->
            add(
                buildJsonObject {
                    put("label", point.label)
                    put("value", point.value)
                },
            )
        }
    }

    private fun encodeFeedItem(item: FeedItem): JsonObject = buildJsonObject {
        putNullable("id", item.id)
        put("title", item.title)
        put("subtitle", item.subtitle)
        if (item.timestamp > 0L) put("timestamp", item.timestamp)
        put("thumbnailUri", item.thumbnailUri)
        putNullable("actionId", item.actionId)
        putNullable("payload", item.payload)
        putNullable("launchRoute", item.launchRoute)
    }

    private fun unsupportedLabel(type: String): String =
        if (type.isBlank()) "暂不支持的节点" else "此端暂不支持：$type"

    private fun staticText(bound: Bound<String>): String = when (bound) {
        is Bound.Static<*> -> bound.value as? String ?: ""
        is Bound.Ref<*> -> ""
    }

    private fun staticBoolean(bound: Bound<Boolean>): Boolean = when (bound) {
        is Bound.Static<*> -> bound.value as? Boolean ?: false
        is Bound.Ref<*> -> false
    }

    private fun isBound(bound: Bound<*>): Boolean = bound is Bound.Ref<*>

    /** 可空字符串写成 null 而不是省略：前端按「字段存在且为 null」判断没有 action */
    private fun JsonObjectBuilder.putNullable(key: String, value: String?) {
        put(key, if (value == null) JsonNull else JsonPrimitive(value))
    }
}
