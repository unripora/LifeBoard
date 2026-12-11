package com.lifeboard.shared.ui.plugin.widget

import com.lifeboard.plugin.api.ActionResult
import com.lifeboard.shared.platform.PluginInvoker
import com.lifeboard.shared.service.FakePluginHost
import com.lifeboard.shared.service.FakePluginInvoker
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class SharedPluginWidgetsBackendTest {
    @Test
    fun `动作异常向桥传播而不是走旧提示兜底`() {
        var received: List<String?>? = null
        val invoker = object : PluginInvoker by FakePluginInvoker() {
            override suspend fun onAction(
                pluginId: String, actionId: String, value: String?, instanceId: String,
            ): ActionResult = ActionResult.ShowMessage("旧入口会把错误转成提示")

            override suspend fun onActionChecked(
                pluginId: String, actionId: String, value: String?, instanceId: String,
            ): ActionResult {
                received = listOf(pluginId, actionId, value, instanceId)
                error("脚本执行失败")
            }
        }
        val backend = SharedPluginWidgetsBackend(invoker, FakePluginHost())
        val failure = assertThrows(IllegalStateException::class.java) {
            runBlocking { backend.action("com.p", "sync", "payload", "account-a") }
        }
        assertEquals("脚本执行失败", failure.message)
        assertEquals(listOf("com.p", "sync", "payload", "account-a"), received)
    }

    @Test
    fun `合法插件提示原样返回`() = runBlocking {
        val result = ActionResult.ShowMessage("同步完成")
        val invoker = object : PluginInvoker by FakePluginInvoker() {
            override suspend fun onActionChecked(
                pluginId: String, actionId: String, value: String?, instanceId: String,
            ): ActionResult = result
        }
        val backend = SharedPluginWidgetsBackend(invoker, FakePluginHost())
        assertEquals(result, backend.action("com.p", "sync", null, ""))
    }
}
