package com.lifeboard.shared.service

import com.lifeboard.plugin.api.ActionResult
import com.lifeboard.plugin.api.PluginNode
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.platform.PluginHost
import com.lifeboard.shared.platform.PluginInvoker
import com.lifeboard.shared.platform.PluginWebBackend
import com.lifeboard.shared.platform.PluginWebFetchRequest
import com.lifeboard.shared.platform.PluginWidgetsBackend
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

/** surface 运行时解析预算：与 Rust Core 保持同一口径 */
private const val SURFACE_BUDGET_MS = 2_500L

/** 运行期配置下发预算：超时按「没有配置」处理，不阻塞详情页 */
private const val WEB_CONFIG_BUDGET_MS = 1_500L

/** 运行期配置上限：序列化后 64 KiB，超过按「没有配置」处理 */
private const val WEB_CONFIG_MAX_BYTES = 64 * 1024

/**
 * 插件运行时能力（从 `ApplicationServices` 拆出，M-pre 技术债偿还）。
 *
 * 覆盖桥协议里「宿主替插件干活」的几条：插件卡片树、插件网页入口、
 * 受控网络请求、动作与会话输入、顶栏卡片聚合。失败一律折成可展示的返回值，
 * 前端只需要一句人话。
 *
 * @param widgets 插件卡片能力；未装配时列表/树为空，动作返回失败
 * @param web 插件网页入口与代理网络；未装配时前端回落到节点协议
 * @param host 插件清单；顶栏卡片聚合用它拿显示名与信任状态
 * @param invoker 插件业务调用；顶栏卡片聚合用它调 `headerUi`
 */
class PluginRuntimeService(
    private val widgets: PluginWidgetsBackend?,
    private val web: PluginWebBackend?,
    private val host: PluginHost? = null,
    private val invoker: PluginInvoker? = null,
) {

    /**
     * 对应桥方法 `panel.widget.list`（M5b-E）。
     *
     * 列出所有可信插件声明的卡片；未装配插件后端时为空，弹窗据此显示「没有可用卡片」。
     */
    suspend fun widgetList(): List<PluginWidgetDto> =
        widgets?.listWidgets()?.map { entry ->
            PluginWidgetDto(
                pluginId = entry.pluginId,
                pluginName = entry.pluginName,
                widgetId = entry.widgetId,
                title = entry.title,
                size = entry.size.name,
            )
        } ?: emptyList()

    /**
     * 对应桥方法 `panel.widget.tree`（M5b-E）。
     *
     * 每次调用都重新问插件要 `detailUi`，与 Compose 版一致：插件升级后页签里的卡片
     * 自动换成新界面，宿主不缓存也不做失效迁移。插件缺失或移除该 widget 时返回 null。
     */
    suspend fun widgetTree(pluginId: String, widgetId: String): PluginNode? =
        widgets?.tree(pluginId, widgetId)

    /**
     * 对应桥方法 `plugin.header.list`。
     *
     * 只调用已信任插件；单插件失败跳过，不影响其它插件。
     * Kotlin 回退路径使用；Rust 核心路径在 `services/plugin_header.rs`。
     */
    suspend fun headerList(pluginIds: List<String>?): PluginHeaderListDto {
        val host = host ?: return PluginHeaderListDto(emptyList())
        val invoker = invoker ?: return PluginHeaderListDto(emptyList())
        val filter = pluginIds?.toSet()
        val cards = mutableListOf<PluginHeaderCardDto>()
        for (summary in host.refresh()) {
            if (cards.size >= 12) break
            if (!summary.trusted) continue
            if (filter != null && summary.pluginId !in filter) continue
            val items = runCatchingCancellable { invoker.headerUi(summary.pluginId) }.getOrNull()
                ?: continue
            for (card in items.take(4)) {
                if (cards.size >= 12) break
                cards += PluginHeaderCardDto(
                    pluginId = summary.pluginId,
                    pluginName = summary.displayName,
                    cardId = card.id,
                    title = card.title,
                    icon = card.icon,
                    value = card.value,
                    caption = card.caption,
                    tone = card.tone,
                    actionId = card.actionId,
                    actionValue = card.actionValue,
                    launch = card.launch,
                    launchRoute = card.launchRoute,
                )
            }
        }
        return PluginHeaderListDto(cards)
    }

    /**
     * 对应桥方法 `plugin.web.page`（M7）。
     *
     * 没有网页入口不是错误：前端据此回落到 M6 的节点协议渲染，
     * 所以返回 `available=false` 而不是抛异常。
     */
    suspend fun pluginWebPage(
        pluginId: String,
        instanceId: String = "",
        purpose: String = "view",
        route: String = "",
    ): PluginWebPageDto {
        val backend = web ?: return PluginWebPageDto(false, message = "插件网页能力未装配")
        val isSurface = purpose == "surface"
        val page = runCatchingCancellable {
            backend.page(
                pluginId = pluginId,
                instanceId = instanceId,
                purpose = purpose,
                budgetMs = if (isSurface) SURFACE_BUDGET_MS else 0,
                route = route,
            )
        }.getOrElse {
            return PluginWebPageDto(
                available = false,
                message = it.message ?: "读取插件页面失败",
                purpose = purpose,
                instanceId = instanceId,
            )
        } ?: return PluginWebPageDto(
            available = false,
            message = "这个插件没有网页入口",
            purpose = purpose,
            instanceId = instanceId,
        )
        return PluginWebPageDto(
            available = true,
            entry = page.entry,
            html = page.html,
            external = page.external,
            purpose = purpose,
            instanceId = instanceId,
            resolutionId = null,
            // Kotlin 回滚路径暂不登记平台解析快照；M3 的 skin 只走默认 Rust Core 快照，
            // 这里保持 null 让前端回退到原页面，不伪造 ID。
            // skin 也必须为 null：没有 resolutionId 的皮肤声明会被前端判成 blocked，
            // 反而把本来能打开的页面挡住。
            origin = null,
            skin = null,
        )
    }

    /**
     * 对应桥方法 `plugin.web.config`。
     *
     * 宿主前端在构造 iframe 的 `init` 消息时调用：带 1500ms 超时问插件要一次
     * 运行期配置，解析后原样交给页面（`window.lifeboard.config`）。
     *
     * 失败一律给 `config = null`，绝不让详情页加载失败：未实现、未信任、
     * 执行抛错、超时、超过 64 KiB 与非法 JSON 都走这一条。
     * 信任校验由 [PluginInvoker] 的实现负责（与 `webPage` 同一条边界）。
     */
    suspend fun pluginWebConfig(
        pluginId: String,
        instanceId: String = "",
    ): PluginWebConfigDto {
        val invoker = invoker ?: return PluginWebConfigDto()
        val raw = withTimeoutOrNull(WEB_CONFIG_BUDGET_MS) {
            runCatchingCancellable { invoker.webConfig(pluginId, instanceId) }.getOrNull()
        } ?: return PluginWebConfigDto()
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed == "null" || trimmed == "undefined") {
            return PluginWebConfigDto()
        }
        if (trimmed.toByteArray(Charsets.UTF_8).size > WEB_CONFIG_MAX_BYTES) {
            AppLogger.warn("插件 $pluginId 的 webConfig 超过 64 KiB，已忽略")
            return PluginWebConfigDto()
        }
        val element: JsonElement = runCatchingCancellable {
            Json.parseToJsonElement(trimmed)
        }.getOrNull() ?: return PluginWebConfigDto()
        return PluginWebConfigDto(element)
    }

    /**
     * 对应桥方法 `http.fetch`（M7）。
     *
     * 所有失败折成 `ok=false`：iframe 里需要一句可展示的话，而不是异常。
     */
    suspend fun httpFetch(
        pluginId: String,
        request: PluginWebFetchRequest,
    ): HttpFetchResultDto {
        val backend = web ?: return HttpFetchResultDto(false, error = "插件网页能力未装配")
        val result = runCatchingCancellable { backend.fetch(pluginId, request) }.getOrElse {
            return HttpFetchResultDto(false, error = it.message ?: "网络请求失败")
        }
        return HttpFetchResultDto(
            ok = result.ok,
            status = result.status,
            headers = result.headers,
            body = result.body,
            bodyBase64 = result.bodyBase64,
            error = result.error,
        )
    }

    /**
     * 对应桥方法 `plugin.action`（M5b-E）。
     *
     * 动作失败折成 `{ok:false}` 而不是抛异常：前端只需要提示一句；
     * 桥层的参数错误才用异常表达。
     */
    suspend fun pluginAction(pluginId: String, actionId: String, value: String?): ActionResultDto {
        val backend = widgets ?: return ActionResultDto(false, "插件能力未装配")
        val result = runCatchingCancellable { backend.action(pluginId, actionId, value) }
            .getOrElse { return ActionResultDto(false, it.message ?: "插件动作执行失败") }
        return when (result) {
            is ActionResult.ShowMessage -> ActionResultDto(true, result.text)
            else -> ActionResultDto(true, null)
        }
    }

    /**
     * 对应桥方法 `plugin.session.submit`（M6）：把输入投给插件会话源。
     * 未装配或会话未连接时返回 `{ok:false}`，前端据此提示而不是静默丢消息。
     */
    suspend fun sessionSubmit(pluginId: String, key: String, text: String): ActionResultDto {
        val backend = widgets ?: return ActionResultDto(false, "插件能力未装配")
        val ok = runCatchingCancellable { backend.submitSession(pluginId, key, text) }.getOrDefault(false)
        return if (ok) ActionResultDto(true, null) else ActionResultDto(false, "会话未连接或暂不支持发送")
    }
}

/**
 * 与 `runCatching` 相同，但取消原样抛出。
 *
 * `runCatching` 会把 [CancellationException] 也收成失败值：调用方协程已被取消，
 * 却继续往下走并返回一条「失败」结果，破坏结构化并发（与 `BridgeDispatcher.dispatch` 同一做法）。
 */
internal inline fun <T> runCatchingCancellable(block: () -> T): Result<T> = try {
    Result.success(block())
} catch (cancel: CancellationException) {
    throw cancel
} catch (error: Throwable) {
    Result.failure(error)
}
