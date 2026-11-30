package com.lifeboard.shared.service

import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * `MetricsService` 的降级与新建校验（S5）。
 *
 * 分组与读数的完整口径由 `MetricQueryService` 保证（已有测试），
 * 这里只验证本服务不会在未装配依赖时抛异常、不会把空名写进库。
 */
class MetricsServiceTest {

    @Test
    fun `未装配面板时返回空分组`() = runBlocking {
        val page = MetricsService().page()

        assertEquals("暂无指标", page.summary)
        assertTrue(page.groups.isEmpty())
        assertTrue(page.today.isNotBlank())
    }

    @Test
    fun `新建指标拒绝空名`() = runBlocking {
        val service = MetricsService(FakePanelScope())

        assertFalse(service.create("   ", "COUNT"))
    }

    @Test
    fun `未装配提醒能力时动作返回失败`() = runBlocking {
        val service = RemindService()

        val status = service.status()
        assertTrue(status.permissions.isEmpty())
        assertTrue(status.tasks.isEmpty())

        val result = service.test("create", "WEAK", null)
        assertFalse(result.ok)
        assertTrue(result.message.contains("提醒能力"))
    }
}
