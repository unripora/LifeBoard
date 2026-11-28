package com.lifeboard.shared.plugin.js

import com.lifeboard.shared.platform.DeliveryLevel
import com.lifeboard.shared.platform.NotificationRequest
import com.lifeboard.shared.platform.Notifier
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * `ctx.notify` 的桥接行为：同 tag 覆盖、每小时限频、缺少标题时失败。
 *
 * 这三条都是「错了用户会真的被骚扰或完全收不到」的规则，
 * 用假实现直接验证，不拉 QuickJS。
 */
class PluginNotifyBridgeTest {

    private class FakeNotifier : Notifier {
        val requests = mutableListOf<NotificationRequest>()

        override suspend fun notify(request: NotificationRequest): DeliveryLevel {
            requests += request
            return DeliveryLevel.WEAK
        }

        override suspend fun cancel(id: Int) = Unit

        override suspend fun isPermitted(): Boolean = true

        override suspend fun openPermissionSettings() = Unit
    }

    private fun bridge(notifier: Notifier?): JsPluginContextBridge = JsPluginContextBridge(
        contextProvider = { error("本用例不应触碰 PluginContext") },
        pluginIdProvider = { "demo.plugin" },
        notifierProvider = notifier?.let { { it } },
    )

    @Test
    fun sameTagOverwritesWithSameNotificationId() {
        val notifier = FakeNotifier()
        val bridge = bridge(notifier)
        bridge.invoke("ctx.notify", """[{"title":"同步中","tag":"sync"}]""")
        bridge.invoke("ctx.notify", """[{"title":"同步完成","tag":"sync"}]""")

        assertEquals(2, notifier.requests.size)
        assertEquals(notifier.requests[0].id, notifier.requests[1].id, "同 tag 必须复用同一个 id")
        assertEquals(JsPluginContextBridge.NOTIFY_CHANNEL_ID, notifier.requests[0].channelId)
        assertEquals("plugin:demo.plugin", notifier.requests[0].payload)
    }

    @Test
    fun differentTagsGetDifferentIds() {
        val notifier = FakeNotifier()
        val bridge = bridge(notifier)
        bridge.invoke("ctx.notify", """[{"title":"A","tag":"a"}]""")
        bridge.invoke("ctx.notify", """[{"title":"B","tag":"b"}]""")
        assertTrue(notifier.requests[0].id != notifier.requests[1].id)
    }

    @Test
    fun rateLimitedAfterTenPerHour() {
        val notifier = FakeNotifier()
        val bridge = bridge(notifier)
        repeat(10) { bridge.invoke("ctx.notify", """[{"title":"第 $it 条"}]""") }
        val reply = bridge.invoke("ctx.notify", """[{"title":"第十一条"}]""")

        assertEquals(10, notifier.requests.size, "超出上限的后不应继续投递")
        assertContains(reply, "rate-limited")
    }

    @Test
    fun missingTitleFails() {
        val notifier = FakeNotifier()
        val reply = bridge(notifier).invoke("ctx.notify", """[{"body":"无标题"}]""")
        assertTrue(notifier.requests.isEmpty())
        assertTrue(reply.contains("error") || reply.contains("title"), "应如实报错：$reply")
    }

    @Test
    fun missingNotifierFailsWithoutThrowing() {
        val reply = bridge(null).invoke("ctx.notify", """[{"title":"x"}]""")
        assertTrue(reply.contains("error") || reply.contains("通知"), "应如实报错：$reply")
    }
}
