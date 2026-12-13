package com.lifeboard.shared.bridge

import com.lifeboard.shared.platform.PluginList
import com.lifeboard.shared.platform.PluginWebFetchRequest
import com.lifeboard.shared.plugin.LoginUiDto
import com.lifeboard.shared.plugin.PluginInstallResultDto
import com.lifeboard.shared.plugin.PluginPageDto
import com.lifeboard.shared.plugin.PluginRawDto
import com.lifeboard.shared.plugin.PluginRowDto
import com.lifeboard.shared.proxy.PluginProxyAllowlistDto
import com.lifeboard.shared.proxy.PluginProxyAuditEntryDto
import com.lifeboard.shared.proxy.PluginProxyConfigureRequest
import com.lifeboard.shared.proxy.PluginProxyServer
import com.lifeboard.shared.proxy.PluginProxyStatusDto
import com.lifeboard.shared.proxy.PluginProxyTokenDto
import com.lifeboard.shared.service.ActionResultDto
import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.service.HttpFetchResultDto
import com.lifeboard.shared.service.PluginHeaderListDto
import com.lifeboard.shared.service.PluginWebConfigDto
import com.lifeboard.shared.service.PluginWebPageDto
import com.lifeboard.shared.task.TaskCenter
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * `plugin.*`、插件网页/代理与 `http.fetch` 的桥方法注册（从 `ApplicationBridge` 拆出）。
 *
 * `plugin.action` 成功后要广播一次运行期事件，所以这里需要事件总线；
 * 代理端口可空，未装配时 6 个 `plugin.proxy.*` 仍注册并返回安全默认值，
 * 保证 [BridgeContract.IMPLEMENTED] 的注册完整性断言成立。
 */
internal fun BridgeDispatcher.registerPluginMethods(
    services: ApplicationServices,
    eventBus: BridgeEventBus,
    proxy: PluginProxyServer?,
) {
    register(BridgeContract.PLUGIN_ACTION) { params ->
        val pluginId = params.requireString("pluginId")
        val result = services.pluginAction(
            pluginId = pluginId,
            actionId = params.requireString("actionId"),
            value = params.optionalString("value"),
        )
        // 动作成功后广播一次运行期事件：iframe 收到后可以刷新自己的视图。
        // QuickJS 的 ctx.live 接入时复用同一条通道，前端不需要再改。
        if (result.ok) {
            eventBus.emit(
                BridgeContract.EVENT_PLUGIN_LIVE,
                buildJsonObject {
                    put("pluginId", pluginId)
                    put("kind", "action")
                },
            )
        }
        BridgeJson.encodeToJsonElement(ActionResultDto.serializer(), result)
    }

    register(BridgeContract.PLUGIN_HEADER_LIST) { params ->
        val ids = (params as? JsonObject)?.get("pluginIds")?.let { element ->
            (element as? JsonArray)?.mapNotNull { item ->
                (item as? JsonPrimitive)?.takeIf { it.isString }?.content
            }
        }
        BridgeJson.encodeToJsonElement(
            PluginHeaderListDto.serializer(),
            services.pluginHeaderList(ids),
        )
    }

    register(BridgeContract.PLUGIN_WEB_PAGE) { params ->
        BridgeJson.encodeToJsonElement(
            PluginWebPageDto.serializer(),
            services.pluginWebPage(
                pluginId = params.requireString("pluginId"),
                instanceId = params.optionalString("instanceId").orEmpty(),
                purpose = params.optionalString("purpose") ?: "view",
                // 站内位置：老前端不传，保持空串即「首页」
                route = params.optionalString("route").orEmpty(),
            ),
        )
    }

    register(BridgeContract.PLUGIN_WEB_CONFIG) { params ->
        BridgeJson.encodeToJsonElement(
            PluginWebConfigDto.serializer(),
            services.pluginWebConfig(
                pluginId = params.requireString("pluginId"),
                instanceId = params.optionalString("instanceId").orEmpty(),
            ),
        )
    }

    register(BridgeContract.HTTP_FETCH) { params ->
        val obj = params as? JsonObject ?: throw BridgeParamException("参数必须是 JSON 对象")
        val headers = (obj["headers"] as? JsonObject)?.entries
            ?.mapNotNull { (key, value) ->
                (value as? JsonPrimitive)?.takeIf { it.isString }?.let { key to it.content }
            }
            ?.toMap()
            .orEmpty()
        BridgeJson.encodeToJsonElement(
            HttpFetchResultDto.serializer(),
            services.httpFetch(
                pluginId = obj.requireString("pluginId"),
                request = PluginWebFetchRequest(
                    url = obj.requireString("url"),
                    method = obj.optionalString("method") ?: "GET",
                    headers = headers,
                    body = obj.optionalString("body"),
                    timeoutMs = (obj["timeoutMs"] as? JsonPrimitive)?.longOrNull,
                ),
            ),
        )
    }

    // ───────── 本地代理端口（M7b） ─────────

    register(BridgeContract.PLUGIN_PROXY_STATUS) {
        BridgeJson.encodeToJsonElement(
            PluginProxyStatusDto.serializer(),
            proxy?.status() ?: PluginProxyStatusDto.unavailable(),
        )
    }

    register(BridgeContract.PLUGIN_PROXY_CONFIGURE) { params ->
        val obj = params as? JsonObject ?: throw BridgeParamException("参数必须是 JSON 对象")
        val request = PluginProxyConfigureRequest(
            enabled = obj.requireBoolean("enabled"),
            host = obj.optionalString("host"),
            port = (obj["port"] as? JsonPrimitive)?.intOrNull,
            remoteConfirmed = (obj["remoteConfirmed"] as? JsonPrimitive)?.booleanOrNull ?: false,
            ipAllowlist = (obj["ipAllowlist"] as? JsonArray)?.mapNotNull { element ->
                (element as? JsonPrimitive)?.takeIf { it.isString }?.content
            },
        )
        BridgeJson.encodeToJsonElement(
            PluginProxyStatusDto.serializer(),
            proxy?.configure(request) ?: PluginProxyStatusDto.unavailable(),
        )
    }

    register(BridgeContract.PLUGIN_PROXY_TOKEN) { params ->
        val pluginId = params.requireString("pluginId")
        val rotate = (params as? JsonObject)
            ?.let { (it["rotate"] as? JsonPrimitive)?.booleanOrNull }
            ?: false
        val dto = proxy?.token(pluginId, rotate) ?: PluginProxyTokenDto(pluginId, "")
        BridgeJson.encodeToJsonElement(PluginProxyTokenDto.serializer(), dto)
    }

    register(BridgeContract.PLUGIN_PROXY_AUDIT) { params ->
        val limit = (params as? JsonObject)
            ?.let { (it["limit"] as? JsonPrimitive)?.intOrNull }
            ?: 100
        BridgeJson.encodeToJsonElement(
            ListSerializer(PluginProxyAuditEntryDto.serializer()),
            proxy?.audits(limit).orEmpty(),
        )
    }

    register(BridgeContract.PLUGIN_PROXY_ALLOWLIST) { params ->
        val pluginId = params.requireString("pluginId")
        val dto = proxy?.allowlist(pluginId)
            ?: PluginProxyAllowlistDto(pluginId, emptyList(), null, emptyList(), false)
        BridgeJson.encodeToJsonElement(PluginProxyAllowlistDto.serializer(), dto)
    }

    register(BridgeContract.PLUGIN_PROXY_ALLOWLIST_SET) { params ->
        val obj = params as? JsonObject ?: throw BridgeParamException("参数必须是 JSON 对象")
        val pluginId = obj.requireString("pluginId")
        val reset = (obj["reset"] as? JsonPrimitive)?.booleanOrNull ?: false
        val entries = (obj["entries"] as? JsonArray)
            ?.mapNotNull { element ->
                (element as? JsonPrimitive)?.takeIf { it.isString }?.content
            }
            .orEmpty()
        val dto = proxy?.setAllowlist(pluginId, entries, reset)
            ?: PluginProxyAllowlistDto(pluginId, emptyList(), null, emptyList(), false)
        BridgeJson.encodeToJsonElement(PluginProxyAllowlistDto.serializer(), dto)
    }

    register(BridgeContract.PLUGIN_SESSION_SUBMIT) { params ->
        BridgeJson.encodeToJsonElement(
            ActionResultDto.serializer(),
            services.sessionSubmit(
                pluginId = params.requireString("pluginId"),
                key = params.requireString("key"),
                text = params.requireString("text"),
            ),
        )
    }

    // ───────── 插件列表与详情（M5c） ─────────

    register(BridgeContract.PLUGIN_LIST) {
        BridgeJson.encodeToJsonElement(PluginList.serializer(), services.pluginList())
    }

    register(BridgeContract.PLUGIN_PAGE) {
        BridgeJson.encodeToJsonElement(PluginPageDto.serializer(), services.pluginPage())
    }

    register(BridgeContract.PLUGIN_INSTALL) {
        val result = trackedTask("安装插件", "导入插件包") { services.pluginInstall() }
        BridgeJson.encodeToJsonElement(PluginInstallResultDto.serializer(), result)
    }

    register(BridgeContract.PLUGIN_OVERWRITE) { params ->
        JsonPrimitive(services.pluginOverwrite(params.requireBoolean("confirm")))
    }

    register(BridgeContract.PLUGIN_TRUST) { params ->
        JsonPrimitive(services.pluginTrust(params.requireString("archiveName")))
    }

    register(BridgeContract.PLUGIN_DELETE_PENDING) { params ->
        JsonPrimitive(services.pluginDeletePending(params.requireString("archiveName")))
    }

    register(BridgeContract.PLUGIN_ENABLED) { params ->
        JsonPrimitive(
            services.pluginSetEnabled(
                pluginId = params.requireString("pluginId"),
                enabled = params.requireBoolean("enabled"),
            ),
        )
    }

    register(BridgeContract.PLUGIN_UNINSTALL) { params ->
        JsonPrimitive(
            services.pluginUninstall(
                pluginId = params.requireString("pluginId"),
                clearData = params.requireBoolean("clearData"),
            ),
        )
    }

    register(BridgeContract.PLUGIN_CLEAR_DATA) { params ->
        JsonPrimitive(services.pluginClearData(params.requireString("pluginId")))
    }

    register(BridgeContract.PLUGIN_SYNC) { params ->
        val pluginId = params.requireString("pluginId")
        val result = trackedTask("同步插件", pluginId) { services.pluginSync(pluginId) }
        BridgeJson.encodeToJsonElement(ActionResultDto.serializer(), result)
    }

    register(BridgeContract.PLUGIN_AUTH) { params ->
        val values = (params as? JsonObject)?.get("values")?.let { element ->
            (element as? JsonObject)?.mapValues { (_, value) ->
                (value as? JsonPrimitive)?.content ?: ""
            }
        } ?: emptyMap()
        BridgeJson.encodeToJsonElement(
            LoginUiDto.serializer(),
            services.pluginAuth(
                pluginId = params.requireString("pluginId"),
                intent = params.requireString("intent"),
                values = values,
            ),
        )
    }

    register(BridgeContract.PLUGIN_DETAIL) { params ->
        val detail = services.pluginDetail(params.requireString("pluginId"))
        buildJsonObject {
            put(
                "info",
                detail.info?.let {
                    BridgeJson.encodeToJsonElement(PluginRowDto.serializer(), it)
                } ?: JsonNull,
            )
            put("root", PluginNodeJson.encode(detail.root) ?: JsonNull)
        }
    }

    register(BridgeContract.PLUGIN_DETAIL_RAW) { params ->
        BridgeJson.encodeToJsonElement(
            PluginRawDto.serializer(),
            services.pluginDetailRaw(
                pluginId = params.requireString("pluginId"),
                from = params.optionalString("from"),
                to = params.requireString("to"),
            ),
        )
    }
}

/**
 * 把一次长操作登记成后台任务，同时保留桥的「请求-响应」语义。
 *
 * 不能直接用 `TaskCenter.launch`：那是 fire-and-forget，调用方拿不到结果。
 * 这里用 `begin` + `finish/fail` 包住原本的 suspend 调用，结果照常返回；
 * 失败时任务列表记录原因，异常仍抛回桥层，由桥统一编码成错误。
 */
private suspend fun <T> trackedTask(
    title: String,
    detail: String,
    block: suspend () -> T,
): T {
    val handle = TaskCenter.begin(title, detail)
    return try {
        block().also { handle.finish() }
    } catch (error: CancellationException) {
        handle.fail("已取消")
        throw error
    } catch (error: Throwable) {
        handle.fail(error.message ?: "失败")
        throw error
    }
}
