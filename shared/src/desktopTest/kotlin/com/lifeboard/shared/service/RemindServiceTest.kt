package com.lifeboard.shared.service

import com.lifeboard.core.model.RemindLevel
import com.lifeboard.core.model.TaskConfig
import com.lifeboard.shared.platform.RemindBackend
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * `RemindService` 的三档测试与清理动作（S5）。
 *
 * 用内存后端：这一层只做「建任务 → 重排 → 触发 → 清理」的编排，
 * 真闹钟由平台实现负责，不该进单测。
 */
class RemindServiceTest {

    @Test
    fun `状态带出权限与任务档位`() = runBlocking {
        val backend = FakeRemindBackend(
            permissions = listOf(
                RemindBackend.PermissionItem("notification", "通知权限", "用于提醒", true, true),
            ),
            tasks = listOf(task(id = 7, level = RemindLevel.STRONG)),
        )
        val status = RemindService(backend).status()

        assertEquals(1, status.permissions.size)
        assertTrue(status.permissions.first().granted)
        assertEquals(1, status.tasks.size)
        assertEquals("强提醒", status.tasks.first().level)
        assertEquals(7L, status.tasks.first().id)
    }

    @Test
    fun `创建弱提醒任务后重排闹钟`() = runBlocking {
        val backend = FakeRemindBackend()
        val result = RemindService(backend).test("create", "WEAK", null)

        assertTrue(result.ok)
        assertTrue(result.message.contains("测试·弱提醒"))
        assertEquals(1, backend.tasks.size)
        val created = backend.tasks.first()
        assertEquals(RemindLevel.WEAK, created.remindLevel)
        assertEquals(999.0, created.threshold)
        assertEquals(1, backend.rescheduleCount)
    }

    @Test
    fun `立即触发返回后端文案`() = runBlocking {
        val backend = FakeRemindBackend(tasks = listOf(task(id = 3, level = RemindLevel.NONE)))

        val result = RemindService(backend).test("trigger", null, 3)
        assertTrue(result.ok)
        assertEquals("任务 #3 未达成，已发送不提醒", result.message)

        val missing = RemindService(backend).test("trigger", null, 99)
        assertFalse(missing.ok)
        assertTrue(missing.message.contains("不存在"))
    }

    @Test
    fun `清理只删除测试任务`() = runBlocking {
        val backend = FakeRemindBackend(
            tasks = listOf(
                task(id = 1, level = RemindLevel.WEAK, title = "测试·弱提醒"),
                task(id = 2, level = RemindLevel.WEAK, title = "早起打卡"),
            ),
        )

        val result = RemindService(backend).test("clear", null, null)

        assertTrue(result.ok)
        assertTrue(result.message.contains("1 个"))
        assertEquals(listOf(2L), backend.tasks.map { it.id })
        assertEquals(listOf(1L), backend.cancelled)
    }

    private fun task(
        id: Long,
        level: RemindLevel,
        title: String = "测试·${com.lifeboard.shared.platform.remindLevelName(level)}",
    ) = TaskConfig(
        id = id,
        title = title,
        source = com.lifeboard.core.model.builtinRef(com.lifeboard.core.model.SourceType.SCREEN_TIME),
        metricBucket = com.lifeboard.plugin.api.MetricBucket.DURATION_MINUTES,
        threshold = 999.0,
        remindLevel = level,
    )
}

/** 提醒后端内存实现：记录创建/重排/取消，触发返回固定文案 */
private class FakeRemindBackend(
    private val permissions: List<RemindBackend.PermissionItem> = emptyList(),
    tasks: List<TaskConfig> = emptyList(),
) : RemindBackend {
    val tasks: MutableList<TaskConfig> = tasks.toMutableList()
    var rescheduleCount = 0
    val cancelled = mutableListOf<Long>()
    private var seq = 100L

    override suspend fun checkPermissions(): List<RemindBackend.PermissionItem> = permissions

    override suspend fun listTasks(): List<TaskConfig> = tasks.toList()

    override suspend fun createTask(task: TaskConfig): Long {
        val id = ++seq
        tasks.add(task.copy(id = id))
        return id
    }

    override suspend fun deleteTask(id: Long) {
        tasks.removeAll { it.id == id }
    }

    override suspend fun rescheduleAll() {
        rescheduleCount++
    }

    override suspend fun cancelTask(id: Long) {
        cancelled.add(id)
    }

    override suspend fun evaluateAndRemind(taskId: Long): String? {
        val task = tasks.firstOrNull { it.id == taskId } ?: return null
        return "任务 #$taskId 未达成，已发送${com.lifeboard.shared.platform.remindLevelName(task.remindLevel)}"
    }
}
