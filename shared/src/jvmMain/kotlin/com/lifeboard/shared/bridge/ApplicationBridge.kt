package com.lifeboard.shared.bridge

import com.lifeboard.shared.proxy.PluginProxyServer
import com.lifeboard.shared.service.ApplicationServices
import kotlinx.serialization.json.JsonElement

/**
 * 把 [ApplicationServices] 注册到桥上（M1）。
 *
 * ## 为什么单独一层
 *
 * [BridgeDispatcher] 只管「方法名 → 处理器」，不知道业务；
 * [ApplicationServices] 只管业务，不知道 JSON。这一层是二者的接缝：
 * 解码参数、调用服务、编码结果。壳层（M2/M3）只持有 dispatcher 与事件总线。
 *
 * ## 注册代码按域分文件
 *
 * 单文件曾超过 500 行，现按域拆为：
 * [registerPanelMethods]（`panel.*` / `panel.task.*`）、
 * [registerPluginMethods]（`plugin.*` / 网页 / 代理 / `http.fetch`）、
 * [registerAppSettingsMethods]（`app.*` / `settings.*` / `log.*`）、
 * [registerTaskMethods]（`app.tasks`）。
 * 本类只保留构造与装配，注册顺序不影响语义。
 *
 * ## 返回值约定
 *
 * 成功一律 `{ok:true, result:...}`；`settings.get` 未设置时 `result` 为 JSON null，
 * 前端据此区分「没设过」与空串。
 *
 * @param services 业务入口
 * @param dispatcher 可注入以便测试；默认新建一份
 */
class ApplicationBridge(
    private val services: ApplicationServices,
    val dispatcher: BridgeDispatcher = BridgeDispatcher(),
    /** 宿主 → 前端的事件总线；壳层订阅 `eventBus.events` 推给页面（M7 起两端都接） */
    val eventBus: BridgeEventBus = BridgeEventBus(),
    /**
     * 本地代理端口（M7b）。
     *
     * 可空：纯测试环境不装配；此时 6 个 `plugin.proxy.*` 方法仍会注册，
     * 只是返回安全默认值，保证 [BridgeContract.IMPLEMENTED] 的注册完整性断言成立。
     */
    val proxy: PluginProxyServer? = null,
) {

    init {
        dispatcher.registerPanelMethods(services)
        dispatcher.registerPluginMethods(services, eventBus, proxy)
        dispatcher.registerAppSettingsMethods(services)
        dispatcher.registerBarcodeMethods(services)
        dispatcher.registerTaskMethods(services)
        dispatcher.registerPluginOrderMethods(services)
        dispatcher.registerRulesMethods(services)
        dispatcher.registerTrendMethods(services)
        dispatcher.registerMetricsMethods(services)
        dispatcher.registerRemindMethods(services)
        dispatcher.registerNoticeMethods(services)
    }

    /** 供壳层直接调用的入口：返回 JS 侧要收到的 JSON 字符串 */
    suspend fun handle(method: String, params: JsonElement?): String =
        dispatcher.encode(dispatcher.dispatch(method, params))
}
