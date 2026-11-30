package com.lifeboard.shared.bridge

import com.lifeboard.shared.platform.NativeStatusBackend
import com.lifeboard.shared.platform.NativeStatusItem
import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.service.FakeAppInfo
import com.lifeboard.shared.service.FakeDashboardStore
import com.lifeboard.shared.service.FakePluginHost
import com.lifeboard.shared.service.FakeSettings
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * 桥接层（M1）单测。
 *
 * 覆盖四条 DoD：方法可被调用、未知方法有明确错误、处理器异常转错误响应、
 * 事件可以广播。另加一条集成断言：注册表与 [BridgeContract.IMPLEMENTED] 一致，
 * 防止「协议里写了、代码里没注册」。
 */
class BridgeDispatcherTest {

    @Test
    fun `注册的方法可被调用并返回结果`() = runBlocking {
        val dispatcher = BridgeDispatcher()
        dispatcher.register("echo") { params -> params }

        val response = dispatcher.dispatch("echo", JsonPrimitive("hi"))

        assertEquals(BridgeResponse.Ok(JsonPrimitive("hi")), response)
        assertTrue(dispatcher.encode(response).contains("\"ok\":true"))
    }

    @Test
    fun `未知方法返回 METHOD_NOT_FOUND`() = runBlocking {
        val response = BridgeDispatcher().dispatch("nope")

        assertTrue(response is BridgeResponse.Failure)
        assertEquals(BridgeDispatcher.CODE_METHOD_NOT_FOUND, (response as BridgeResponse.Failure).code)
    }

    @Test
    fun `处理器异常转为 HANDLER_ERROR`() = runBlocking {
        val dispatcher = BridgeDispatcher()
        dispatcher.register("boom") { error("插件抛错") }

        val response = dispatcher.dispatch("boom")

        assertTrue(response is BridgeResponse.Failure)
        val failure = response as BridgeResponse.Failure
        assertEquals(BridgeDispatcher.CODE_HANDLER_ERROR, failure.code)
        assertEquals("插件抛错", failure.message)
    }

    @Test
    fun `参数不合法转为 INVALID_PARAMS`() = runBlocking {
        val dispatcher = BridgeDispatcher()
        dispatcher.register("need") { params ->
            JsonPrimitive(params.requireString("key"))
        }

        val response = dispatcher.dispatch("need", buildJsonObject { put("other", "x") })

        assertTrue(response is BridgeResponse.Failure)
        assertEquals(BridgeDispatcher.CODE_INVALID_PARAMS, (response as BridgeResponse.Failure).code)
    }

    @Test
    fun `事件可以广播给订阅者`() = runBlocking {
        val bus = BridgeEventBus()
        // UNDISPATCHED：先把订阅建立起来再发事件。事件流按设计不重放，
        // 延迟启动的订阅者会错过已经发出的事件
        val received = async(start = CoroutineStart.UNDISPATCHED) {
            withTimeout(1_000) { bus.events.first() }
        }

        bus.emit(BridgeContract.EVENT_PLUGIN_CHANGED, JsonPrimitive("mihealth"))

        val event = received.await()
        assertEquals(BridgeContract.EVENT_PLUGIN_CHANGED, event.event)
        assertEquals(JsonPrimitive("mihealth"), event.payload)
    }

    @Test
    fun `ApplicationBridge 注册表与协议实现清单一致`() {
        val services = ApplicationServices(
            settings = FakeSettings(),
            info = FakeAppInfo(),
            dashboardStore = FakeDashboardStore(),
            pluginHost = FakePluginHost(),
        )

        val bridge = ApplicationBridge(services)

        assertEquals(BridgeContract.IMPLEMENTED, bridge.dispatcher.registeredMethods())
    }

    @Test
    fun `settings set 经桥写入后 get 能读回`() = runBlocking {
        val settings = FakeSettings()
        val bridge = ApplicationBridge(
            ApplicationServices(settings, FakeAppInfo(), FakeDashboardStore(), FakePluginHost()),
        )

        val setResponse = bridge.dispatcher.dispatch(
            BridgeContract.SETTINGS_SET,
            buildJsonObject {
                put("key", "theme_mode")
                put("value", "DARK")
            },
        )
        assertEquals(BridgeResponse.Ok(kotlinx.serialization.json.JsonNull), setResponse)

        val getResponse = bridge.dispatcher.dispatch(
            BridgeContract.SETTINGS_GET,
            buildJsonObject { put("key", "theme_mode") },
        )
        assertEquals(BridgeResponse.Ok(JsonPrimitive("DARK")), getResponse)
    }

    @Test
    fun `plugin page 返回空列表而不是错误`() = runBlocking {
        val bridge = ApplicationBridge(
            ApplicationServices(FakeSettings(), FakeAppInfo(), FakeDashboardStore(), FakePluginHost()),
        )

        val response = bridge.dispatcher.dispatch(BridgeContract.PLUGIN_PAGE)

        assertTrue(response is BridgeResponse.Ok)
        val text = BridgeDispatcher().encode(response)
        assertTrue(text.contains("\"engineUnavailable\":false"))
        assertTrue(text.contains("\"installed\":[]"))
    }

    @Test
    fun `plugin trust 缺参数返回 INVALID_PARAMS`() = runBlocking {
        val bridge = ApplicationBridge(
            ApplicationServices(FakeSettings(), FakeAppInfo(), FakeDashboardStore(), FakePluginHost()),
        )

        val response = bridge.dispatcher.dispatch(
            BridgeContract.PLUGIN_TRUST,
            buildJsonObject { put("wrong", "x") },
        )

        assertTrue(response is BridgeResponse.Failure)
        assertEquals(BridgeDispatcher.CODE_INVALID_PARAMS, (response as BridgeResponse.Failure).code)
    }

    @Test
    fun `plugin detail 返回 info 与 root 两个字段`() = runBlocking {
        val bridge = ApplicationBridge(
            ApplicationServices(FakeSettings(), FakeAppInfo(), FakeDashboardStore(), FakePluginHost()),
        )

        val response = bridge.dispatcher.dispatch(
            BridgeContract.PLUGIN_DETAIL,
            buildJsonObject { put("pluginId", "ghost") },
        )

        assertTrue(response is BridgeResponse.Ok)
        val text = BridgeDispatcher().encode(response)
        assertTrue(text.contains("\"info\":null"))
        assertTrue(text.contains("\"root\":null"))
    }

    @Test
    fun `log page 缺分页参数返回 INVALID_PARAMS`() = runBlocking {
        val bridge = ApplicationBridge(
            ApplicationServices(FakeSettings(), FakeAppInfo(), FakeDashboardStore(), FakePluginHost()),
        )

        val response = bridge.dispatcher.dispatch(
            BridgeContract.LOG_PAGE,
            buildJsonObject { put("level", "INFO") },
        )

        assertTrue(response is BridgeResponse.Failure)
        assertEquals(BridgeDispatcher.CODE_INVALID_PARAMS, (response as BridgeResponse.Failure).code)
    }

    @Test
    fun `app icon 用 dataUri 包装 null`() = runBlocking {
        val bridge = ApplicationBridge(
            ApplicationServices(FakeSettings(), FakeAppInfo(), FakeDashboardStore(), FakePluginHost()),
        )

        val response = bridge.dispatcher.dispatch(BridgeContract.APP_ICON)

        assertTrue(response is BridgeResponse.Ok)
        assertTrue(BridgeDispatcher().encode(response).contains("\"dataUri\":null"))
    }

    @Test
    fun `未装配采集能力时 settings collection 降级为不支持`() = runBlocking {
        val bridge = ApplicationBridge(
            ApplicationServices(FakeSettings(), FakeAppInfo(), FakeDashboardStore(), FakePluginHost()),
        )

        val response = bridge.dispatcher.dispatch(BridgeContract.SETTINGS_COLLECTION)

        assertTrue(response is BridgeResponse.Ok)
        val text = BridgeDispatcher().encode(response)
        assertTrue(text.contains("\"supportsAutoRefresh\":false"))
        assertTrue(text.contains("\"options\":[]"))
    }

    @Test
    fun `未装配原生能力时 app native status 返回不可用`() = runBlocking {
        val bridge = ApplicationBridge(
            ApplicationServices(FakeSettings(), FakeAppInfo(), FakeDashboardStore(), FakePluginHost()),
        )

        val response = bridge.dispatcher.dispatch(BridgeContract.APP_NATIVE_STATUS)

        assertTrue(response is BridgeResponse.Ok)
        val text = BridgeDispatcher().encode(response)
        assertTrue(text.contains("\"available\":false"))
        assertTrue(text.contains("\"items\":[]"))
    }

    @Test
    fun `原生能力装配后按项返回且跳转键原样转交`() = runBlocking {
        val backend = object : NativeStatusBackend {
            override val available: Boolean = true
            override fun items(): List<NativeStatusItem> = listOf(
                NativeStatusItem(
                    key = "notification",
                    title = "通知权限",
                    description = "缺了发不出提醒",
                    granted = false,
                    required = true,
                ),
            )
            override fun openSettings(key: String): Boolean = key == "notification"
        }
        val bridge = ApplicationBridge(
            ApplicationServices(
                settings = FakeSettings(),
                info = FakeAppInfo(),
                dashboardStore = FakeDashboardStore(),
                pluginHost = FakePluginHost(),
                nativeStatus = backend,
            ),
        )

        val status = BridgeDispatcher().encode(
            bridge.dispatcher.dispatch(BridgeContract.APP_NATIVE_STATUS),
        )
        assertTrue(status.contains("\"available\":true"))
        assertTrue(status.contains("\"key\":\"notification\""))

        val opened = BridgeDispatcher().encode(
            bridge.dispatcher.dispatch(
                BridgeContract.APP_NATIVE_OPEN,
                buildJsonObject { put("key", "notification") },
            ),
        )
        assertTrue(opened.contains("true"))
    }
}
