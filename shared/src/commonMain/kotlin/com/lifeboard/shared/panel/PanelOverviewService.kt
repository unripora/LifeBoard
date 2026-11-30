package com.lifeboard.shared.panel

import com.lifeboard.core.util.Dates
import com.lifeboard.plugin.api.MetricBucket
import com.lifeboard.shared.dashboard.CardType
import com.lifeboard.shared.dashboard.DashboardCards
import com.lifeboard.shared.platform.SourceHealthProbe
import com.lifeboard.shared.platform.remindLevelName
import com.lifeboard.shared.repository.DashboardStore
import com.lifeboard.shared.service.MetricReadingDto
import com.lifeboard.shared.service.PanelOverviewDto
import com.lifeboard.shared.service.PanelTaskRowDto
import com.lifeboard.shared.service.SourceHealthDto
import com.lifeboard.shared.service.WeekScoreDto

/**
 * 面板读数聚合（M5b-A）。
 *
 * 桥方法 `panel.overview` 的落点。把任务行、加权得分、本周柱状、断源与指标卡读数
 * 一次算好交给 Web，避免前端为了画四张内置卡再发一串请求。
 *
 * 与 `PanelViewModel` 的关系：读的是同一批 Store 与同一条判定口径，
 * 但不复用 ViewModel（它输出的是 Compose 组装好的 UiState）。这里的输出是
 * 面向桥接的 DTO，字段与前端一一对应。
 *
 * @param scope 面板业务层的数据入口
 * @param dashboardStore 取该页签的指标卡
 * @param healthProbe 断源探测；未装配时断源列表为空
 */
class PanelOverviewService(
    private val scope: PanelScope,
    private val dashboardStore: DashboardStore,
    private val healthProbe: SourceHealthProbe?,
) {

    private val repo = TaskRepository(scope)

    /** 读一个页签的面板数据 */
    suspend fun read(tabId: String): PanelOverviewDto {
        val today = Dates.todayString()
        val todayDate = Dates.today()
        val tasks = repo.getTasksOnce()
        val records = scope.taskStore.getRecordsByDate(today).associateBy { it.taskId }
        val streaks = repo.getStreaksOnce()
        val summaries = runCatching {
            scope.ruleStore.getAllRules().associate { it.id to it.schedule.summary() }
        }.getOrDefault(emptyMap())
        val week = runCatching {
            repo.dailyScores(Dates.weekStart(todayDate), todayDate)
        }.getOrDefault(emptyList())

        val rows = tasks.map { task ->
            val record = records[task.id]
            val streak = streaks[task.id]
            val value = record?.value ?: 0.0
            PanelTaskRowDto(
                taskId = task.id,
                title = task.title,
                enabled = task.enabled,
                completed = record?.completed == true,
                value = value,
                threshold = task.threshold,
                weight = task.weight,
                unit = task.metricBucket.unit,
                windowStartMinute = task.windowStartMinute,
                windowEndMinute = task.windowEndMinute,
                currentStreak = streak?.currentStreak ?: 0,
                bestStreak = streak?.bestStreak ?: 0,
                // 阈值非法时按 0 处理，避免除零（与 TaskRow.progress 口径一致）
                progress = if (task.threshold <= 0.0) 0.0
                else (value / task.threshold).coerceIn(0.0, 1.0),
                ruleSummary = summaries[task.ruleId] ?: "",
                remindLevel = remindLevelName(task.remindLevel),
            )
        }
        val active = rows.filter { it.enabled }

        return PanelOverviewDto(
            date = today,
            available = true,
            weightedScore = active.sumOf { records[it.taskId]?.score ?: 0.0 },
            totalWeight = active.sumOf { it.weight },
            completedCount = rows.count { it.completed },
            activeCount = active.size,
            bestCurrentStreak = rows.maxOfOrNull { it.currentStreak } ?: 0,
            weekScores = week.map { (date, value) ->
                WeekScoreDto(
                    date = date.toString(),
                    label = WEEK_LABELS[date.dayOfWeek.value - 1],
                    value = value,
                )
            },
            brokenSources = brokenSources(),
            rows = rows,
            metrics = readMetrics(tabId, today),
        )
    }

    /** 只保留需要用户处理的两类：缺权限与二期未接入（与 Compose 版一致） */
    private suspend fun brokenSources(): List<SourceHealthDto> {
        val probe = healthProbe ?: return emptyList()
        val entries = runCatching { probe.probeAll() }.getOrDefault(emptyList())
        return entries
            .filter {
                it.state == SourceHealthState.NO_PERMISSION ||
                    it.state == SourceHealthState.NOT_IMPLEMENTED
            }
            .map {
                SourceHealthDto(
                    displayName = it.displayName,
                    message = it.message,
                    state = it.state.name,
                    actionKey = it.actionKey,
                )
            }
    }

    /**
     * 读该页签里的指标卡。
     *
     * 单张失败不影响整页：源被删、插件被卸都折成 `SOURCE_UNAVAILABLE`，
     * 卡片自己会说明原因。没有指标卡时返回空 Map，前端不必区分 null 与空。
     */
    private suspend fun readMetrics(tabId: String, today: String): Map<String, MetricReadingDto> {
        val cards = dashboardStore.getCardsByTab(tabId)
            .filter { DashboardCards.parseType(it.type) == CardType.METRIC }
        if (cards.isEmpty()) return emptyMap()

        val service = MetricQueryService(scope)
        return cards.associate { card ->
            card.cardId to runCatching { service.readCard(card, today) }
                .getOrDefault(MetricResult.SourceUnavailable)
                .toDto(today)
        }
    }
}

/** 指标读数 → 桥接 DTO。展示文本在这里算好，前端不做量纲判断 */
private fun MetricResult.toDto(today: String): MetricReadingDto = when (this) {
    is MetricResult.Value -> MetricReadingDto(
        state = STATE_VALUE,
        title = reading.title,
        valueText = formatReading(reading),
        unit = reading.unit,
        date = reading.date,
        fallback = reading.date != today,
    )

    MetricResult.NoData -> MetricReadingDto(
        state = STATE_NO_DATA,
        title = "指标",
        valueText = "还没有数据",
        unit = "",
        date = null,
        fallback = false,
    )

    MetricResult.SourceUnavailable -> MetricReadingDto(
        state = STATE_SOURCE_UNAVAILABLE,
        title = "指标",
        valueText = "数据源已不存在",
        unit = "",
        date = null,
        fallback = false,
    )
}

/** 量纲决定读数的写法：FLAG 说完成/未完成，睡眠换成小时，其余只规整小数 */
private fun formatReading(reading: MetricReading): String = when (reading.bucket) {
    MetricBucket.FLAG -> if (reading.value > 0.0) "完成" else "未完成"
    MetricBucket.SLEEP_MINUTES -> "%.1f 小时".format(reading.value / 60.0)
    else -> {
        val number = if (reading.value == reading.value.toInt().toDouble()) {
            reading.value.toInt().toString()
        } else {
            "%.1f".format(reading.value)
        }
        if (reading.unit.isEmpty()) number else "$number ${reading.unit}"
    }
}

const val STATE_VALUE = "VALUE"
const val STATE_NO_DATA = "NO_DATA"
const val STATE_SOURCE_UNAVAILABLE = "SOURCE_UNAVAILABLE"

private val WEEK_LABELS = listOf("一", "二", "三", "四", "五", "六", "日")
