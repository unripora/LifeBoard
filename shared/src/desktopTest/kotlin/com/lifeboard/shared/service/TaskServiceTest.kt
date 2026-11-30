package com.lifeboard.shared.service

import com.lifeboard.shared.task.BackgroundTask
import kotlinx.coroutines.flow.MutableStateFlow
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * 后台任务快照（S1）的服务层单测。
 *
 * 断言快照保持任务中心给的顺序，字段原样透传，空列表不伪造占位。
 */
class TaskServiceTest {

    @Test
    fun `快照带出进行中与已完成的任务`() {
        val flow = MutableStateFlow(
            listOf(
                BackgroundTask(
                    id = 2,
                    title = "同步插件",
                    detail = "dsh",
                    startedAt = 200,
                    running = true,
                ),
                BackgroundTask(
                    id = 1,
                    title = "导入数据",
                    startedAt = 100,
                    finishedAt = 150,
                    running = false,
                    error = "网络不通",
                ),
            ),
        )

        val dto = TaskService(flow).snapshot()

        assertEquals(2, dto.tasks.size)
        assertTrue(dto.tasks[0].running)
        assertEquals("同步插件", dto.tasks[0].title)
        assertEquals("dsh", dto.tasks[0].detail)
        assertFalse(dto.tasks[1].running)
        assertEquals("网络不通", dto.tasks[1].error)
    }

    @Test
    fun `没有任务时返回空列表`() {
        val dto = TaskService(MutableStateFlow(emptyList())).snapshot()

        assertTrue(dto.tasks.isEmpty())
    }
}
