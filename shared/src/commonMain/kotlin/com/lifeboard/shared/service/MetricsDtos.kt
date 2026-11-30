package com.lifeboard.shared.service

import kotlinx.serialization.Serializable

/**
 * 指标页的数据契约（S5）。
 *
 * 字段口径以 `MetricsScreen` / `MetricsViewModel` 为准：三组（原生 / 自定义 / 插件）
 * 与当天读数。读数取「今天」那一行，没有数据时给「暂无数据」而不是 0——
 * 0 会被误读成「有记录但记为 0」。
 */
@Serializable
data class MetricsPageDto(
    /** 读数日期，界面副标题用 */
    val today: String,
    /** 头部小字：「原生 2 · 自定义 3 · 插件 15」 */
    val summary: String,
    val groups: List<MetricsGroupDto>,
)

/** 一个分组（原生 / 自定义 / 某插件），顺序与「添加指标卡」一致 */
@Serializable
data class MetricsGroupDto(
    val name: String,
    val items: List<MetricItemDto>,
)

/** 一行指标：名称、量纲与当天读数 */
@Serializable
data class MetricItemDto(
    val sourceKey: String,
    val metricKey: String?,
    val displayName: String,
    val metricLabel: String,
    val unit: String,
    val valueText: String,
    val hasData: Boolean,
)
