package com.lifeboard.shared.service

import kotlinx.serialization.Serializable

/**
 * 趋势页的数据契约（S4）。
 *
 * 字段口径以 `TrendScreen` / `TrendViewModel` 为准：区间汇总、每日得分与完成率、
 * 分任务达成率与连击、屏幕使用时长。前端只负责画图，不重算任何指标——
 * 「日均」「全达成天数」「达成率」都由宿主按同一套查询口径算好再下发，
 * 否则 Web 与 Compose 两端的数字会悄悄分叉。
 */
@Serializable
data class TrendPageDto(
    /** `WEEK` / `MONTH`，回显用户当前选择 */
    val range: String,
    val summary: TrendSummaryDto,
    val daily: List<TrendDayDto>,
    val tasks: List<TrendTaskDto>,
    /**
     * 屏幕使用时长；null 表示这一端没有该能力（未装配后端），
     * 前端整块不画，而不是画一张永远空着的卡片。
     */
    val screenTime: TrendScreenTimeDto? = null,
)

/** 区间汇总：累计得分 / 日均得分 / 平均完成率（0..1）/ 全达成天数 */
@Serializable
data class TrendSummaryDto(
    val totalScore: Double,
    val averageScore: Double,
    val averageCompletion: Double,
    val perfectDays: Int,
)

/** 某一天的得分与完成率（完成率 = 达成数 / 记录数，空日为 0） */
@Serializable
data class TrendDayDto(
    val date: String,
    val score: Double,
    val completion: Double,
)

/** 单个任务在本区间内的达成情况与连击 */
@Serializable
data class TrendTaskDto(
    val id: Long,
    val title: String,
    val enabled: Boolean,
    val completedDays: Int,
    val totalDays: Int,
    /** 0..1，前端画进度条 */
    val rate: Double,
    val currentStreak: Int,
    val bestStreak: Int,
)

/** 屏幕使用时长块：今日 / 本周 / 本周每日曲线 / 今日分应用排行 */
@Serializable
data class TrendScreenTimeDto(
    val hasPermission: Boolean,
    val todayMinutes: Double,
    val weekMinutes: Double,
    val weekDaily: List<ScreenTimeDayDto>,
    val appUsage: List<ScreenTimeAppDto>,
)

/** 屏幕时长曲线上的一个点 */
@Serializable
data class ScreenTimeDayDto(
    val date: String,
    val minutes: Double,
)

/** 今日分应用用量，已按分钟降序 */
@Serializable
data class ScreenTimeAppDto(
    val packageName: String,
    val label: String,
    val minutes: Double,
)
