package com.lifeboard.shared.plugin.js

import java.nio.file.Files
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Android 任务驱动（`PluginTaskRuntime`）的行为测试。
 *
 * 不碰真机：用一个假的任务表桥 + 同步返回的 `invokeStep`，验证
 * 「按批推进、进度上报、取消、失败、同实例单任务」这些纯逻辑。
 */
class PluginTaskRuntimeTest {

    private class RecordingBridge : PluginTaskBridge {
        val progressLines = mutableListOf<String>()
        val finishes = mutableListOf<Triple<Long, String?, String?>>()
        val cancelledIds = mutableSetOf<Long>()
        var sequence = 0L

        override fun start(title: String, detail: String, pluginId: String): Long = ++sequence

        override fun progress(id: Long, detail: String) {
            progressLines += detail
        }

        override fun finish(id: Long, detail: String?, error: String?) {
            finishes += Triple(id, detail, error)
        }

        override fun cancelled(id: Long): Boolean = id in cancelledIds
    }

    private fun context(): FakePluginContext {
        val dir = Files.createTempDirectory("lb-task-test").toFile()
        return FakePluginContext("com.lifeboard.plugin.demo", dir)
    }

    private fun options(total: Long? = 5) = PluginTaskRunOptions(
        kind = "sync-bills",
        title = "同步账单",
        total = total,
        unit = "条",
        cursor = "",
        budgetMs = 5_000,
    )

    private suspend fun awaitIdle(runtime: PluginTaskRuntime, id: Long) {
        withTimeout(5_000) {
            while (runtime.snapshot(id)?.running != false) delay(10)
        }
    }

    @Test
    fun `按批推进并在完成时上报进度`() = runBlocking {
        val bridge = RecordingBridge()
        val steps = ArrayDeque(
            listOf(
                """{"cursor":"2","done":2,"message":"第一批"}""",
                """{"cursor":"5","done":5,"finished":true}""",
            ),
        )
        val runtime = PluginTaskRuntime(bridge) { _, _ -> steps.removeFirstOrNull() }
        val id = runtime.start(context(), options())

        awaitIdle(runtime, id)

        assertTrue(bridge.progressLines.toString(), bridge.progressLines.any { it.contains("2 / 5") })
        assertTrue(bridge.progressLines.toString(), bridge.progressLines.last().contains("5 / 5"))
        assertEquals(1, bridge.finishes.size)
        assertNull("正常完成不应带错误", bridge.finishes[0].third)
        assertEquals(5L, runtime.snapshot(id)?.done ?: -1L)
    }

    @Test
    fun `取消在批次边界生效`() = runBlocking {
        val bridge = RecordingBridge()
        var calls = 0
        val runtime = PluginTaskRuntime(bridge) { _, _ ->
            calls++
            bridge.cancelledIds += 1L
            """{"cursor":"1","done":1}"""
        }
        val id = runtime.start(context(), options())
        awaitIdle(runtime, id)

        assertEquals("取消后不应再调用下一批", 1, calls)
        assertTrue(bridge.finishes[0].second.orEmpty().contains("已取消"))
    }

    @Test
    fun `插件失败结束任务并带错误`() = runBlocking {
        val bridge = RecordingBridge()
        val runtime = PluginTaskRuntime(bridge) { _, _ ->
            """{"done":3,"failed":true,"message":"坏单"}"""
        }
        val id = runtime.start(context(), options())
        awaitIdle(runtime, id)

        assertEquals("坏单", bridge.finishes[0].third)
        assertTrue(runtime.snapshot(id)?.failed == true)
        assertEquals(3L, runtime.snapshot(id)?.done ?: -1L)
    }

    @Test
    fun `同一实例不允许并发任务`() {
        val bridge = RecordingBridge()
        val runtime = PluginTaskRuntime(bridge) { _, _ -> null }
        val context = context()
        val id = runtime.start(context, options())
        val error = runCatching { runtime.start(context, options()) }.exceptionOrNull()
        assertTrue(error is IllegalStateException)
        runtime.shutdown()
        runCatching { awaitIdleSync(runtime, id) }
    }

    @Test
    fun `任务开始创建独立运行时结束回收`() = runBlocking {
        val bridge = RecordingBridge()
        var starts = 0
        var ends = 0
        val runtime = PluginTaskRuntime(
            bridge = bridge,
            pluginId = "p",
            onTaskStart = {
                starts++
                assertEquals("上一次任务运行时尚未回收", starts - 1, ends)
            },
            onTaskEnd = { ends++ },
            invokeStep = { _, _ -> """{"done":1,"finished":true}""" },
        )
        val id = runtime.start(context(), options(total = 1))
        awaitIdle(runtime, id)

        assertEquals(1, starts)
        assertEquals(1, ends)
        assertNull(bridge.finishes[0].third)
    }

    @Test
    fun `任务专用运行时启动失败时结束任务并回收`() = runBlocking {
        val bridge = RecordingBridge()
        var ends = 0
        val runtime = PluginTaskRuntime(
            bridge = bridge,
            pluginId = "p",
            onTaskStart = { throw IllegalStateException("任务运行时启动失败：语法错误") },
            onTaskEnd = { ends++ },
            invokeStep = { _, _ -> """{"done":1,"finished":true}""" },
        )
        val id = runtime.start(context(), options())
        awaitIdle(runtime, id)

        assertEquals(1, ends)
        assertTrue(runtime.snapshot(id)?.failed == true)
        assertTrue(bridge.finishes[0].third.orEmpty().contains("任务运行时启动失败"))
    }

    private fun awaitIdleSync(runtime: PluginTaskRuntime, id: Long) = runBlocking {
        withTimeout(3_000) {
            while (runtime.snapshot(id)?.running == true) delay(10)
        }
    }
}
