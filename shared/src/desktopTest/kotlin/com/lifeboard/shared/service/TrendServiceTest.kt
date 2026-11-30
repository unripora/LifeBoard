package com.lifeboard.shared.service

import com.lifeboard.core.model.DailyRecord
import com.lifeboard.core.model.StreakInfo
import com.lifeboard.core.model.TaskConfig
import com.lifeboard.core.util.Dates
import com.lifeboard.plugin.api.MetricBucket
import com.lifeboard.plugin.api.SourceRef
import com.lifeboard.shared.platform.ScreenTimeBackend
import com.lifeboard.shared.repository.model.AppUsageRecord
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * `TrendService` 的报表口径与降级（S4）。
 *
 * 用内存假实现而不是真库：这一层只做「按区间取数 + 摊平成 DTO」，
 * 查询本身由 `TaskRepository` 负责，真库只会把测试变成迁移回归。
 */
class TrendServiceTest {

    private fun task(id: Long, title: String) = TaskConfig(
        id = id,
        title = title,
        source = SourceRef.Builtin("MANUAL", "手动打卡", MetricBucket.FLAG),
        metricBucket = MetricBucket.FLAG,
        threshold = 1.0,
    )

    @Test
    fun `未装配面板与屏幕时长时返回空报表`() = runBlocking {
        val page = TrendService().page("WEEK")

        assertEquals("WEEK", page.range)
        assertTrue(page.daily.isEmpty())
        assertEquals(0.0, page.summary.totalScore)
        assertEquals(0, page.summary.perfectDays)
        assertTrue(page.tasks.isEmpty())
        assertNull(page.screenTime)
    }

    @Test
    fun `本月汇总与任务达成率来自同一份记录`() = runBlocking {
        val store = FakeTaskStore(listOf(task(1, "早起打卡"), task(2, "阅读 30 分钟")))
        val today = Dates.today()
        val yesterday = today.minusDays(1)
        store.records[1L to today.toString()] =
            DailyRecord(taskId = 1, date = today.toString(), value = 1.0, completed = true, score = 10.0)
        store.records[1L to yesterday.toString()] =
            DailyRecord(taskId = 1, date = yesterday.toString(), value = 1.0, completed = true, score = 6.0)
        store.streaks[1] = StreakInfo(taskId = 1, currentStreak = 2, bestStreak = 5, lastDate = today.toString())

        val page = TrendService(FakePanelScope(taskStore = store)).page("MONTH")

        assertEquals("MONTH", page.range)
        assertEquals(30, page.daily.size)
        // 累计 / 日均与每日得分同源
        assertEquals(16.0, page.summary.totalScore)
        assertEquals(16.0 / 30, page.summary.averageScore, 1e-9)
        assertEquals(2, page.daily.count { it.score > 0 })
        // 两天都有记录且全部完成 → 两个全达成日
        assertEquals(2, page.summary.perfectDays)
        assertEquals(2, page.daily.count { it.completion >= 0.999 })

        // 达成率高的任务排前面；连击取 StreakInfo
        val first = page.tasks.first()
        assertEquals("早起打卡", first.title)
        assertEquals(2, first.completedDays)
        assertEquals(30, first.totalDays)
        assertEquals(2.0 / 30, first.rate, 1e-9)
        assertEquals(2, first.currentStreak)
        assertEquals(5, first.bestStreak)
        assertEquals(0, page.tasks.last().completedDays)
    }

    @Test
    fun `屏幕时长装配后随报表下发`() = runBlocking {
        val page = TrendService(screenTime = FakeScreenTime()).page("WEEK")

        val screenTime = assertNotNull(page.screenTime)
        assertTrue(screenTime.hasPermission)
        assertEquals(96.0, screenTime.todayMinutes)
        assertEquals(640.0, screenTime.weekMinutes)
        assertEquals(2, screenTime.weekDaily.size)
        assertEquals(82.0, screenTime.appUsage.first().minutes)
    }

    @Test
    fun `未知区间回落到本周`() = runBlocking {
        val page = TrendService().page("YEAR")
        assertEquals("WEEK", page.range)
    }
}

/** 屏幕时长假实现：固定数字，验证 DTO 映射 */
private class FakeScreenTime : ScreenTimeBackend {
    override suspend fun hasPermission(): Boolean = true
    override suspend fun collectNow(): Boolean = true
    override suspend fun todayMinutes(): Double = 96.0
    override suspend fun thisWeekMinutes(): Double = 640.0
    override suspend fun thisWeekDaily(): List<ScreenTimeBackend.DailyPoint> = listOf(
        ScreenTimeBackend.DailyPoint("2026-11-28", 70.0),
        ScreenTimeBackend.DailyPoint("2026-11-29", 96.0),
    )
    override suspend fun todayAppUsage(): List<AppUsageRecord> = listOf(
        AppUsageRecord(date = "2026-11-29", packageName = "code", minutes = 82.0, label = "编辑器"),
        AppUsageRecord(date = "2026-11-29", packageName = "browser", minutes = 14.0, label = "浏览器"),
    )
}
