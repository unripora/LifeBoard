package com.lifeboard.app.rust

import com.lifeboard.plugin.api.ActionResult
import com.lifeboard.plugin.api.AuthState
import com.lifeboard.plugin.api.HeaderCard
import com.lifeboard.plugin.api.LoginOptions
import com.lifeboard.plugin.api.LoginResult
import com.lifeboard.plugin.api.MetricSeries
import com.lifeboard.plugin.api.PluginHealth
import com.lifeboard.plugin.api.PluginNode
import com.lifeboard.shared.platform.CollectOutcome
import com.lifeboard.shared.platform.PluginInvoker
import com.lifeboard.shared.platform.PluginWebBackend
import com.lifeboard.shared.platform.PluginWebFetchRequest
import com.lifeboard.shared.platform.PluginWebFetchResult
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

/** UniFFI 插件回调异常分支：失败必须落到协议定义的非成功状态。 */
class AndroidPluginCallbacksTest {

    @Test
    fun `顶栏回调保留 surface 入口和原有动作字段`() {
        val invoker = object : PluginInvoker by ThrowingInvoker {
            override suspend fun headerUi(pluginId: String, instanceId: String) = listOf(
                HeaderCard("surface", "沉浸页", "book", "打开", launch = "surface"),
                HeaderCard("both", "双动作", "book", "打开", actionId = "fallback", launch = "surface"),
                HeaderCard("plain", "普通卡", "book", "查看"),
            )
        }
        val json = requireNotNull(AndroidHostPluginInvoker(invoker).headerUiJson("demo", "second"))
        val cards = Json.parseToJsonElement(json).jsonArray
        assertEquals("surface", cards[0].jsonObject["launch"]?.jsonPrimitive?.content)
        assertEquals("surface", cards[1].jsonObject["launch"]?.jsonPrimitive?.content)
        assertEquals("fallback", cards[1].jsonObject["actionId"]?.jsonPrimitive?.content)
        assertFalse(cards[2].jsonObject.containsKey("launch"))
    }

    @Test
    fun `登录回调异常返回 FAILURE 而不是 SUCCESS`() {
        val json = AndroidHostPluginInvoker(ThrowingInvoker).loginJson(
            pluginId = "demo",
            instanceId = "",
            intent = "SUBMIT",
            valuesJson = "{}",
        )
        val result = Json.parseToJsonElement(json).jsonObject
        assertEquals("FAILURE", result["state"]?.jsonPrimitive?.content)
        assertEquals("login failed", result["message"]?.jsonPrimitive?.content)
    }

    @Test
    fun `动作回调取消返回 done false`() {
        val json = AndroidHostPluginInvoker(CancellingInvoker).actionJson(
            pluginId = "demo",
            instanceId = "",
            actionId = "refresh",
            value = null,
        )
        val result = Json.parseToJsonElement(json).jsonObject
        assertFalse(result["done"]?.jsonPrimitive?.boolean ?: true)
        assertEquals("cancelled", result["message"]?.jsonPrimitive?.content)
    }

    @Test
    fun `动作抛异常经过调用入口返回明确失败种类`() {
        val result = Json.parseToJsonElement(AndroidHostPluginInvoker(ThrowingInvoker)
            .actionJson("demo", "", "refresh", null)).jsonObject
        assertEquals("failed", result["kind"]?.jsonPrimitive?.content)
        assertEquals("action failed", result["message"]?.jsonPrimitive?.content)
        assertFalse(result["done"]?.jsonPrimitive?.boolean ?: true)
    }

    @Test
    fun `严格入口成功提示不能被当成执行失败`() {
        val invoker = object : PluginInvoker by ThrowingInvoker {
            override suspend fun onActionChecked(
                pluginId: String, actionId: String, value: String?, instanceId: String,
            ): ActionResult = ActionResult.ShowMessage("请稍后")
        }
        val result = Json.parseToJsonElement(AndroidHostPluginInvoker(invoker)
            .actionJson("demo", "", "refresh", null)).jsonObject
        assertFalse(result.containsKey("kind"))
        assertEquals("请稍后", result["message"]?.jsonPrimitive?.content)
    }

    @Test
    fun `网页回调异常返回 ok false`() {
        val json = AndroidHostPluginWeb(ThrowingWeb).fetchJson(
            pluginId = "demo",
            instanceId = "",
            requestJson = "{\"url\":\"https://example.com\"}",
        )
        val result = Json.parseToJsonElement(json).jsonObject
        assertFalse(result["ok"]?.jsonPrimitive?.boolean ?: true)
        assertEquals(0, result["status"]?.jsonPrimitive?.int)
        assertEquals("fetch failed", result["error"]?.jsonPrimitive?.content)
    }

    private object ThrowingInvoker : PluginInvoker {
        override suspend fun login(
            pluginId: String,
            inputs: Map<String, String>,
            options: LoginOptions?,
            instanceId: String,
        ): LoginResult = error("login failed")

        override suspend fun logout(pluginId: String, instanceId: String) = Unit

        override suspend fun authState(pluginId: String, instanceId: String): AuthState? = null

        override suspend fun detailUi(pluginId: String, instanceId: String): PluginNode? = null

        override suspend fun onAction(
            pluginId: String,
            actionId: String,
            value: String?,
            instanceId: String,
        ): ActionResult = error("action failed")

        override suspend fun health(
            pluginId: String,
            instanceId: String,
        ): PluginHealth = PluginHealth.Healthy

        override suspend fun metricSeries(
            pluginId: String,
            days: Int,
            instanceId: String,
        ): List<MetricSeries> = emptyList()

        override suspend fun collectNow(
            pluginId: String,
            instanceId: String,
        ): CollectOutcome = CollectOutcome.NoData
    }

    private object CancellingInvoker : PluginInvoker {
        override suspend fun login(
            pluginId: String,
            inputs: Map<String, String>,
            options: LoginOptions?,
            instanceId: String,
        ): LoginResult = LoginResult.Failure("unused")

        override suspend fun logout(pluginId: String, instanceId: String) = Unit

        override suspend fun authState(pluginId: String, instanceId: String): AuthState? = null

        override suspend fun detailUi(pluginId: String, instanceId: String): PluginNode? = null

        override suspend fun onAction(
            pluginId: String,
            actionId: String,
            value: String?,
            instanceId: String,
        ): ActionResult = throw CancellationException("cancelled")

        override suspend fun health(
            pluginId: String,
            instanceId: String,
        ): PluginHealth = PluginHealth.Healthy

        override suspend fun metricSeries(
            pluginId: String,
            days: Int,
            instanceId: String,
        ): List<MetricSeries> = emptyList()

        override suspend fun collectNow(
            pluginId: String,
            instanceId: String,
        ): CollectOutcome = CollectOutcome.NoData
    }

    private object ThrowingWeb : PluginWebBackend {
        override suspend fun page(
            pluginId: String,
            instanceId: String,
            purpose: String,
            budgetMs: Long,
            route: String,
        ) = null

        override suspend fun fetch(
            pluginId: String,
            request: PluginWebFetchRequest,
            instanceId: String,
        ): PluginWebFetchResult = error("fetch failed")
    }
}
