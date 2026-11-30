package com.lifeboard.shared.service

import com.lifeboard.core.util.Dates
import com.lifeboard.shared.panel.PanelScope
import com.lifeboard.shared.panel.TaskRepository
import com.lifeboard.shared.platform.ScreenTimeBackend
import com.lifeboard.shared.trend.TrendRange
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * 趋势页服务（S4）。
 *
 * ## 为什么复用 TaskRepository 而不重写查询
 *
 * `TrendViewModel` 的统计口径（本周从周一起算、缺失日补 0、完成率按当日记录数、
 * 连击取 `StreakInfo`）已经被面板与提醒链路共用。Web 壳若另写一份 SQL 聚合，
 * 同一用户在趋势页与面板卡上会看到两个不同的分数，用户会先怀疑数据。
 * 这里直接调 [TaskRepository] 的同一批方法，只把结果摊平成 DTO。
 *
 * ## 区间语义
 *
 * `WEEK` 从本周一开始（不是「近 7 天」），`MONTH` 为近 30 天；
 * 与 [TrendViewModel] 完全一致。分任务达成率的统计天数仍用区间天数，
 * 与 Compose 版一致，避免图表与排行对不上。
 *
 * @param panelScope 面板数据入口；未装配时返回空报表而不是抛异常
 * @param screenTime 屏幕时长后端；未装配时 [TrendPageDto.screenTime] 为 null
 */
class TrendService(
    private val panelScope: PanelScope? = null,
    private val screenTime: ScreenTimeBackend? = null,
) {

    /** 对应桥方法 `trend.page` */
    suspend fun page(range: String): TrendPageDto = withContext(Dispatchers.Default) {
        val selected = parseRange(range)
        val scope = panelScope
        if (scope == null) {
            return@withContext TrendPageDto(
                range = selected.name,
                summary = TrendSummaryDto(0.0, 0.0, 0.0, 0),
                daily = emptyList(),
                tasks = emptyList(),
                screenTime = loadScreenTime(),
            )
        }

        val repo = TaskRepository(scope)
        val today = Dates.today()
        // 本周按周一起算：「近 7 天」会让周视图在周一显示上周末的数据
        val start = if (selected == TrendRange.WEEK) Dates.weekStart(today) else today.minusDays(29)

        val scores = runCatching { repo.dailyScores(start, today) }.getOrDefault(emptyList())
        val completion = runCatching { repo.dailyCompletion(start, today) }.getOrDefault(emptyList())
        val completionByDate = completion.associate { it.first to it.second }

        val daily = scores.map { (date, score) ->
            TrendDayDto(
                date = date.toString(),
                score = score,
                completion = completionByDate[date] ?: 0.0,
            )
        }

        val tasks = runCatching {
            val all = repo.getTasksOnce()
            val streaks = repo.getStreaksOnce()
            all.map { task ->
                val history = repo.taskHistory(task.id, selected.days)
                val completedDays = history.count { it.second }
                val totalDays = history.size
                val streak = streaks[task.id]
                TrendTaskDto(
                    id = task.id,
                    title = task.title,
                    enabled = task.enabled,
                    completedDays = completedDays,
                    totalDays = totalDays,
                    rate = if (totalDays <= 0) 0.0 else completedDays.toDouble() / totalDays,
                    currentStreak = streak?.currentStreak ?: 0,
                    bestStreak = streak?.bestStreak ?: 0,
                )
            }.sortedByDescending { it.rate }
        }.getOrDefault(emptyList())

        val totalScore = daily.sumOf { it.score }
        val averageScore = if (daily.isEmpty()) 0.0 else totalScore / daily.size
        val averageCompletion =
            if (daily.isEmpty()) 0.0 else daily.map { it.completion }.average()
        val perfectDays = daily.count { it.completion >= 0.999 }

        TrendPageDto(
            range = selected.name,
            summary = TrendSummaryDto(
                totalScore = totalScore,
                averageScore = averageScore,
                averageCompletion = averageCompletion,
                perfectDays = perfectDays,
            ),
            daily = daily,
            tasks = tasks,
            screenTime = loadScreenTime(),
        )
    }

    /** 屏幕时长；后端缺失或单项读失败时降级为 null / 0，不让整天趋势页挂掉 */
    private suspend fun loadScreenTime(): TrendScreenTimeDto? {
        val backend = screenTime ?: return null
        val granted = runCatching { backend.hasPermission() }.getOrDefault(false)
        return TrendScreenTimeDto(
            hasPermission = granted,
            todayMinutes = runCatching { backend.todayMinutes() }.getOrDefault(0.0),
            weekMinutes = runCatching { backend.thisWeekMinutes() }.getOrDefault(0.0),
            weekDaily = runCatching { backend.thisWeekDaily() }.getOrDefault(emptyList())
                .map { ScreenTimeDayDto(date = it.date, minutes = it.minutes) },
            appUsage = runCatching { backend.todayAppUsage() }.getOrDefault(emptyList())
                .map { ScreenTimeAppDto(packageName = it.packageName, label = it.label, minutes = it.minutes) },
        )
    }

    private fun parseRange(raw: String): TrendRange =
        TrendRange.entries.firstOrNull { it.name == raw.uppercase() } ?: TrendRange.WEEK
}
