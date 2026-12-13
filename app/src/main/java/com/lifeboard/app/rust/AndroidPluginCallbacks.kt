package com.lifeboard.app.rust

import com.lifeboard.plugin.api.ActionResult
import com.lifeboard.plugin.api.AuthState
import com.lifeboard.plugin.api.LoginIntent
import com.lifeboard.plugin.api.LoginOptions
import com.lifeboard.plugin.api.LoginResult
import com.lifeboard.plugin.api.PluginHealth
import com.lifeboard.shared.bridge.PluginNodeJson
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.platform.CollectOutcome
import com.lifeboard.shared.platform.PendingPlugin
import com.lifeboard.shared.platform.PickedFile
import com.lifeboard.shared.platform.PluginDetailStore
import com.lifeboard.shared.platform.PluginHost
import com.lifeboard.shared.platform.PluginInstallResult
import com.lifeboard.shared.platform.PluginInstance
import com.lifeboard.shared.platform.PluginInvoker
import com.lifeboard.shared.platform.PluginSummary
import com.lifeboard.shared.platform.PluginWebBackend
import com.lifeboard.shared.platform.PluginWebFetchRequest
import com.lifeboard.shared.platform.PluginWebFetchResult
import com.lifeboard.shared.platform.PluginWidgetsBackend
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import uniffi.lifeboard_core.HostPluginDetail
import uniffi.lifeboard_core.HostPluginHost
import uniffi.lifeboard_core.HostPluginInvoker
import uniffi.lifeboard_core.HostPluginWeb
import uniffi.lifeboard_core.HostPluginWidgets

/**
 * 插件宿主能力 → Rust 核心的回调适配（Phase 6.2b 续）。
 *
 * ## 为什么全部用 JSON 过边界
 *
 * 插件契约的值对象类型面很大（节点树、登录表单、原始数据），逐个镜像成
 * UniFFI 类型会让绑定膨胀，也会与 Kotlin 既有 DTO 形成两份真相。
 * 核心侧已按 JSON 解析（`ffi/plugin_json.rs`），这里只做「共享接口 → JSON」。
 *
 * ## 线程
 *
 * UniFFI 回调是同步的，而共享接口的方法多为 `suspend`；这里用 `runBlocking`
 * 等待完成，因此**核心桥调用必须在 IO 线程发起**，不能在主线程调。
 * 这与 [AndroidHostCallbacks] 的约束一致。
 */

private val callbackJson = Json {
    encodeDefaults = true
    ignoreUnknownKeys = true
}

/** 插件安装与信任。 */
class AndroidHostPluginHost(
    private val host: PluginHost,
) : HostPluginHost {

    override fun engineAvailable(): Boolean = guarded("engineAvailable", { false }) {
        host.engineAvailable()
    }

    override fun refreshJson(): String = guarded("refresh", { EMPTY_ARRAY }) {
        callbackJson.encodeToString(
            ListSerializer(PluginSummary.serializer()),
            host.refresh(),
        )
    }

    override fun pendingJson(): String = guarded("pending", { EMPTY_ARRAY }) {
        callbackJson.encodeToString(
            ListSerializer(PendingPlugin.serializer()),
            host.pending(),
        )
    }

    override fun brokenJson(): String = guarded("broken", { EMPTY_ARRAY }) {
        callbackJson.encodeToString(
            ListSerializer(PendingPlugin.serializer()),
            host.broken(),
        )
    }

    override fun install(path: String): String = guarded(
        "install",
        { reason -> installResultJson(PluginInstallResult.Failed(reason)) },
    ) {
        installResultJson(host.install(decodePickedFile(path)))
    }

    override fun confirmOverwrite(packageName: String): Boolean =
        guarded("confirmOverwrite", { false }) { host.confirmOverwrite(packageName) }

    override fun discardStaged() {
        guarded("discardStaged", { }) { host.discardStaged() }
    }

    override fun trust(packageName: String, signatureHashes: List<String>): Boolean =
        success { host.trust(packageName, signatureHashes.toSet()) }

    override fun revokeTrust(pluginId: String): Boolean =
        success { host.revokeTrust(pluginId) }

    override fun uninstall(pluginId: String, clearData: Boolean): Boolean =
        success { host.uninstall(pluginId, clearData) }

    override fun clearPluginData(pluginId: String): Boolean =
        success { host.clearPluginData(pluginId) }

    override fun uninstallPending(archiveName: String): Boolean =
        success { host.uninstallPending(archiveName) }

    override fun instancesJson(pluginId: String): String =
        guarded("instances", { EMPTY_ARRAY }) {
            callbackJson.encodeToString(
                ListSerializer(PluginInstance.serializer()),
                host.instances(pluginId),
            )
        }

    override fun instanceCreateJson(pluginId: String, label: String): String? =
        guarded("instanceCreate", { null }) {
            host.createInstance(pluginId, label)?.let { instance ->
                callbackJson.encodeToString(PluginInstance.serializer(), instance)
            }
        }

    override fun instanceRename(pluginId: String, instanceId: String, label: String): Boolean =
        success { host.renameInstance(pluginId, instanceId, label) }

    override fun instanceDelete(pluginId: String, instanceId: String): Boolean =
        success { host.deleteInstance(pluginId, instanceId) }
}

/** 插件业务调用。 */
class AndroidHostPluginInvoker(
    private val invoker: PluginInvoker,
) : HostPluginInvoker {

    override fun healthJson(pluginId: String, instanceId: String): String? =
        guarded("health", { reason -> healthToJson(PluginHealth.Broken(reason)) }) {
            healthToJson(invoker.health(pluginId, instanceId))
        }

    override fun authStateJson(pluginId: String, instanceId: String): String? =
        guarded("authState", { null }) {
            invoker.authState(pluginId, instanceId)?.let(::authToJson)
        }

    override fun detailUiJson(pluginId: String, instanceId: String): String? =
        guarded("detailUi", { null }) {
            PluginNodeJson.encode(invoker.detailUi(pluginId, instanceId))?.toString()
        }

    override fun headerUiJson(pluginId: String, instanceId: String): String? =
        guarded("headerUi", { null }) {
            invoker.headerUi(pluginId, instanceId)?.let { cards ->
                buildJsonArray {
                    cards.forEach { card ->
                        add(
                            buildJsonObject {
                                put("id", card.id)
                                put("title", card.title)
                                put("icon", card.icon)
                                put("value", card.value)
                                card.caption?.let { put("caption", it) }
                                put("tone", card.tone)
                                card.actionId?.let { put("actionId", it) }
                                card.actionValue?.let { put("actionValue", it) }
                                card.launch?.let { put("launch", it) }
                                card.launchRoute?.let { put("launchRoute", it) }
                            },
                        )
                    }
                }.toString()
            }
        }

    override fun collectNowJson(pluginId: String, instanceId: String): String =
        guarded("collectNow", { reason -> collectToJson(CollectOutcome.Failed(reason)) }) {
            collectToJson(invoker.collectNow(pluginId, instanceId))
        }

    override fun loginJson(
        pluginId: String,
        instanceId: String,
        intent: String,
        valuesJson: String,
    ): String =
        guarded("login", { reason -> loginToJson(LoginResult.Failure(reason)) }) {
            val values = parseValues(valuesJson)
            loginToJson(
                invoker.login(pluginId, values, LoginOptions(intentToLogin(intent)), instanceId),
            )
        }

    override fun logout(pluginId: String, instanceId: String) {
        guarded("logout", { }) { invoker.logout(pluginId, instanceId) }
    }

    override fun actionJson(
        pluginId: String,
        instanceId: String,
        actionId: String,
        value: String?,
    ): String =
        guarded("action", ::actionFailureJson) {
            actionToJson(invoker.onActionChecked(pluginId, actionId, value, instanceId))
        }

    /**
     * 会话输入不在 [PluginInvoker] 上（它属于卡片后端），核心当前也走
     * `plugin.session.submit` → 卡片后端，因此这里保持「不支持」。
     */
    override fun submitSession(
        pluginId: String,
        instanceId: String,
        key: String,
        text: String,
    ): Boolean = false
}

/** 详情页原始数据读取。 */
class AndroidHostPluginDetail(
    private val store: PluginDetailStore,
) : HostPluginDetail {

    override fun rawRecordsJson(
        pluginId: String,
        instanceId: String,
        from: String?,
        to: String,
    ): String =
        guarded("rawRecords", { EMPTY_RAW_PAGE }) {
            val page = store.rawRecords(pluginId, from, to, instanceId)
            buildJsonObject {
                put(
                    "groups",
                    buildJsonArray {
                        page.groups.forEach { group ->
                            add(
                                buildJsonObject {
                                    put("metricKey", group.metricKey)
                                    put("displayName", group.displayName)
                                    put("unit", group.unit)
                                    put(
                                        "records",
                                        buildJsonArray {
                                            group.records.forEach { record ->
                                                add(
                                                    buildJsonObject {
                                                        put("timestamp", record.timestamp)
                                                        put("value", record.value)
                                                        put("detail", record.detail)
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
                page.available?.let { (start, end) ->
                    put("availableFrom", start)
                    put("availableTo", end)
                }
            }.toString()
        }
}

/** 插件网页入口与受控网络。 */
class AndroidHostPluginWeb(
    private val backend: PluginWebBackend,
) : HostPluginWeb {

    override fun pageJson(
        pluginId: String,
        instanceId: String,
        purpose: String,
        budgetMs: UInt,
        route: String,
    ): String? = guarded("webPage", { null }) {
        backend.page(pluginId, instanceId, purpose, budgetMs.toLong(), route)?.let { page ->
            buildJsonObject {
                put("entry", page.entry)
                put("html", page.html)
                page.external?.let { put("external", it) }
                page.packageFingerprint?.let { put("packageFingerprint", it) }
                page.skinDeclarationDigest?.let { put("skinDeclarationDigest", it) }
                // M8：manifest 里已校验过的声明，原样作为 JSON 对象交给核心
                page.surfaceEffects?.let { put("surfaceEffects", Json.parseToJsonElement(it)) }
                page.surfaceChrome?.let { put("surfaceChrome", Json.parseToJsonElement(it)) }
                // 核心复验 surface 外部地址要用 manifest 声明的白名单，避免公网地址被误拒
                if (page.httpAllowlist.isNotEmpty()) {
                    put(
                        "httpAllowlist",
                        buildJsonArray { page.httpAllowlist.forEach { add(it) } },
                    )
                }
            }.toString()
        }
    }

    override fun fetchJson(
        pluginId: String,
        instanceId: String,
        requestJson: String,
    ): String = guarded(
        "webFetch",
        { reason -> fetchToJson(PluginWebFetchResult(ok = false, status = 0, error = reason)) },
    ) {
        fetchToJson(backend.fetch(pluginId, parseRequest(requestJson), instanceId))
    }
}

/** 插件卡片。 */
class AndroidHostPluginWidgets(
    private val backend: PluginWidgetsBackend,
) : HostPluginWidgets {

    override fun listWidgetsJson(): String = guarded("listWidgets", { EMPTY_ARRAY }) {
        buildJsonArray {
            backend.listWidgets().forEach { entry ->
                add(
                    buildJsonObject {
                        put("pluginId", entry.pluginId)
                        put("pluginName", entry.pluginName)
                        put("widgetId", entry.widgetId)
                        put("title", entry.title)
                        put("size", entry.size.name)
                        put("instanceId", entry.instanceId)
                        put("instanceLabel", entry.instanceLabel)
                    },
                )
            }
        }.toString()
    }

    override fun treeJson(pluginId: String, instanceId: String, widgetId: String): String? =
        guarded("widgetTree", { null }) {
            PluginNodeJson.encode(backend.tree(pluginId, widgetId, instanceId))?.toString()
        }

    override fun actionJson(
        pluginId: String,
        instanceId: String,
        actionId: String,
        value: String?,
    ): String =
        guarded("widgetAction", ::actionFailureJson) {
            actionToJson(backend.action(pluginId, actionId, value, instanceId))
        }

    override fun submitSession(
        pluginId: String,
        instanceId: String,
        key: String,
        text: String,
    ): Boolean =
        guarded("submitSession", { false }) {
            backend.submitSession(pluginId, key, text, instanceId)
        }
}

// ───────── JSON 编码辅助 ─────────

/** 回调降级时的空列表 / 空原始数据页，形状与核心 `plugin_json` 的解析约定一致 */
private const val EMPTY_ARRAY = "[]"
private const val EMPTY_RAW_PAGE = """{"groups":[]}"""

/**
 * UniFFI 同步回调的统一异常闸门（D.3）。
 *
 * 回调里抛出的异常会穿过 FFI 变成 Rust 侧 panic / `InternalException`，
 * 进而让桥调用协程崩掉、前端 Promise 永不返回。所以每个回调都在这里兜住：
 * 记日志后返回该回调约定的降级值（[fallback] 收到失败原因，用于拼进降级 JSON）。
 *
 * `runBlocking` 内被取消抛出的 `CancellationException` 同样按失败处理：
 * 回调是同步边界，外面没有协程可以继续传播取消。
 */
private fun <T> guarded(name: String, fallback: (String) -> T, block: suspend () -> T): T =
    try {
        runBlocking { block() }
    } catch (t: Throwable) {
        // 不能把取消或其它 Throwable 穿过无 throws 声明的 UniFFI 回调；
        // 统一返回该回调的失败态，且所有 JSON fallback 都明确不是成功。
        AppLogger.error("插件回调 $name 失败，已降级返回", t)
        fallback(t.message ?: t.javaClass.simpleName)
    }

private fun success(block: suspend () -> Unit): Boolean =
    guarded("success", { false }) {
        block()
        true
    }

/** 动作回调失败：显式失败种类供核心中止任务链，普通提示不带此字段。 */
private fun actionFailureJson(reason: String): String = buildJsonObject {
    put("kind", "failed")
    put("done", false)
    put("message", reason)
}.toString()

private fun installResultJson(result: PluginInstallResult): String = when (result) {
    is PluginInstallResult.Installed -> buildJsonObject {
        put("kind", "INSTALLED")
        put("packageName", result.packageName)
        put("versionName", result.versionName)
    }

    is PluginInstallResult.Conflict -> buildJsonObject {
        put("kind", "CONFLICT")
        put("packageName", result.packageName)
        put("versionName", result.incomingVersionName)
        put("existingVersionName", result.existingVersionName)
    }

    is PluginInstallResult.Failed -> buildJsonObject {
        put("kind", "FAILED")
        put("message", result.reason)
    }
}.toString()

private fun healthToJson(health: PluginHealth): String = when (health) {
    PluginHealth.Healthy -> """{"state":"HEALTHY"}"""
    is PluginHealth.Degraded -> buildJsonObject {
        put("state", "DEGRADED")
        put("message", health.message)
    }.toString()

    is PluginHealth.Broken -> buildJsonObject {
        put("state", "BROKEN")
        put("message", health.message)
    }.toString()
}

private fun authToJson(state: AuthState): String = when (state) {
    AuthState.LoggedOut -> """{"state":"LOGGED_OUT"}"""
    is AuthState.LoggedIn -> buildJsonObject {
        put("state", "LOGGED_IN")
        state.accountName?.let { put("accountName", it) }
    }.toString()

    is AuthState.Expired -> buildJsonObject {
        put("state", "EXPIRED")
        state.message?.let { put("message", it) }
    }.toString()
}

private fun collectToJson(outcome: CollectOutcome): String = when (outcome) {
    is CollectOutcome.Success -> buildJsonObject {
        put("state", "SUCCESS")
        put("written", outcome.written)
    }.toString()

    CollectOutcome.NoData -> """{"state":"NO_DATA"}"""
    CollectOutcome.NotLoggedIn -> """{"state":"NOT_LOGGED_IN"}"""
    is CollectOutcome.Failed -> buildJsonObject {
        put("state", "FAILED")
        put("reason", outcome.reason)
    }.toString()
}

private fun loginToJson(result: LoginResult): String = when (result) {
    LoginResult.Success -> """{"state":"SUCCESS"}"""
    is LoginResult.NeedInput -> buildJsonObject {
        put("state", "NEED_INPUT")
        put("prompt", result.prompt)
        put(
            "fields",
            buildJsonArray {
                result.fields.forEach { field ->
                    add(
                        buildJsonObject {
                            put("name", field.name)
                            put("displayName", field.displayName)
                            put("secret", field.secret)
                            put("hint", field.hint)
                        },
                    )
                }
            },
        )
        result.captchaImage?.let { put("captchaImage", it) }
    }.toString()

    is LoginResult.Failure -> buildJsonObject {
        put("state", "FAILURE")
        put("message", result.message)
    }.toString()
}

/** 核心只区分「完成」与「提示一句」；刷新界面的新树由前端动作后再拉。 */
private fun actionToJson(result: ActionResult): String = when (result) {
    is ActionResult.ShowMessage -> buildJsonObject {
        put("done", false)
        put("message", result.text)
    }.toString()

    else -> """{"done":true}"""
}

private fun fetchToJson(result: PluginWebFetchResult): String = buildJsonObject {
    put("ok", result.ok)
    put("status", result.status)
    put(
        "headers",
        buildJsonObject { result.headers.forEach { (key, value) -> put(key, value) } },
    )
    put("body", result.body)
    result.bodyBase64?.let { put("bodyBase64", it) }
    result.error?.let { put("error", it) }
}.toString()

private fun parseRequest(text: String): PluginWebFetchRequest {
    val obj = runCatching { callbackJson.parseToJsonElement(text) as? JsonObject }.getOrNull()
        ?: return PluginWebFetchRequest(url = "")
    fun text(key: String): String? = (obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
    val headers = (obj["headers"] as? JsonObject)?.mapNotNull { (key, value) ->
        (value as? JsonPrimitive)?.takeIf { it.isString }?.let { key to it.content }
    }?.toMap().orEmpty()
    return PluginWebFetchRequest(
        url = text("url").orEmpty(),
        method = text("method") ?: "GET",
        headers = headers,
        body = text("body"),
        timeoutMs = (obj["timeoutMs"] as? JsonPrimitive)?.longOrNull,
    )
}

private fun parseValues(text: String): Map<String, String> {
    val obj = runCatching { callbackJson.parseToJsonElement(text) as? JsonObject }.getOrNull()
        ?: return emptyMap()
    return obj.mapNotNull { (key, value) ->
        (value as? JsonPrimitive)?.content?.let { key to it }
    }.toMap()
}

/**
 * 文件选择回调只过一个字符串：正常是 [AndroidHostFilePicker] 编码的 JSON，
 * 其他平台/旧调用方也可能直接给路径。两种都接受。
 */
private fun decodePickedFile(text: String): PickedFile {
    val obj = runCatching { callbackJson.parseToJsonElement(text) as? JsonObject }.getOrNull()
        ?: return PickedFile(uri = text, displayName = text.substringAfterLast('/'))
    fun field(key: String): String? =
        (obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
    val uri = field("uri") ?: text
    return PickedFile(
        uri = uri,
        displayName = field("displayName") ?: uri.substringAfterLast('/'),
        sizeBytes = (obj["sizeBytes"] as? JsonPrimitive)?.longOrNull ?: 0L,
    )
}

private fun intentToLogin(intent: String): LoginIntent = when (intent) {
    "OPEN" -> LoginIntent.OPEN
    "RESTART" -> LoginIntent.RESTART
    "ABANDON" -> LoginIntent.ABANDON
    else -> LoginIntent.SUBMIT
}
