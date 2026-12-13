package com.lifeboard.shared.service

import kotlinx.serialization.Serializable

/**
 * 桥接协议的数据契约集合。
 *
 * 从 `ApplicationServices.kt` 拆出（技术债：单文件 ≤500 行）：
 * 这些类只描述「Kotlin 侧算好、原样给前端」的结构，不含任何逻辑，
 * 集中在这里便于与 `bridge-contract` 对照。
 */

/** `app.info` 的返回结构。时间一律用字符串，避免 JSON 精度与时区问题 */
@Serializable
data class AppInfoDto(
    val packageId: String,
    val versionName: String,
    val appLabel: String,
    val buildNumber: Long,
    val osDescription: String,
    val deviceDescription: String,
    val minPlatform: String,
    val targetPlatform: String,
    val updatedAt: String,
)

/** `panel.list` 的返回结构 */
@Serializable
data class PanelListDto(
    val tabs: List<PanelTabDto>,
    val cardsByTab: Map<String, List<PanelCardDto>>,
)

/** 一个页签。[route] 为 null 表示用户自建页签 */
@Serializable
data class PanelTabDto(
    val tabId: String,
    val name: String,
    val order: Int,
    val isBuiltin: Boolean,
    val enabled: Boolean,
    val route: String?,
)

/** 一张卡片 */
@Serializable
data class PanelCardDto(
    val cardId: String,
    val type: String,
    val tabId: String,
    val order: Int,
    val sourceKey: String?,
    val metricKey: String?,
    val configJson: String?,
    val enabled: Boolean,
)

/** `panel.overview` 的返回结构 */
@Serializable
data class PanelOverviewDto(
    val date: String,
    /** 面板后端是否已装配；false 时其余字段为空，前端显示说明而不是空白卡 */
    val available: Boolean,
    val weightedScore: Double,
    val totalWeight: Double,
    val completedCount: Int,
    val activeCount: Int,
    val bestCurrentStreak: Int,
    val weekScores: List<WeekScoreDto>,
    val brokenSources: List<SourceHealthDto>,
    val rows: List<PanelTaskRowDto>,
    /** cardId → 指标卡读数 */
    val metrics: Map<String, MetricReadingDto>,
)

/** 本周一天的分值。[label] 是星期中文名，由 Kotlin 侧给出避免前端各写一份 */
@Serializable
data class WeekScoreDto(
    val date: String,
    val label: String,
    val value: Double,
)

/** 一条需要用户处理的断源 */
@Serializable
data class SourceHealthDto(
    val displayName: String,
    val message: String,
    val state: String,
    val actionKey: String?,
)

/** 面板上的一行任务。字段与 `TaskRow` 的展示需求一一对应 */
@Serializable
data class PanelTaskRowDto(
    val taskId: Long,
    val title: String,
    val enabled: Boolean,
    val completed: Boolean,
    val value: Double,
    val threshold: Double,
    val weight: Double,
    val unit: String,
    val windowStartMinute: Int,
    val windowEndMinute: Int,
    val currentStreak: Int,
    val bestStreak: Int,
    val progress: Double,
    val ruleSummary: String,
    val remindLevel: String,
)

/**
 * 指标卡读数。
 *
 * [state] 取 `VALUE` / `NO_DATA` / `SOURCE_UNAVAILABLE`；[valueText] 已在 Kotlin 侧
 * 按量纲格式化（FLAG → 完成/未完成，睡眠 → 小时），前端直接显示。
 * [fallback] 为 true 表示今天没数据、显示的是最近一次的值。
 */
@Serializable
data class MetricReadingDto(
    val state: String,
    val title: String,
    val valueText: String,
    val unit: String,
    val date: String?,
    val fallback: Boolean,
)

/** 指标卡可选的一个数据源 */
@Serializable
data class MetricSourceDto(
    val sourceKey: String,
    val displayName: String,
    val groupName: String,
    val metrics: List<MetricOptionDto>,
)

/** 一个可选指标；[sourceKey] 是落库时该选的键 */
@Serializable
data class MetricOptionDto(
    val sourceKey: String,
    val metricKey: String?,
    val label: String,
    val unit: String,
)

/**
 * `panel.card.add` 的返回结构。
 *
 * [message] 在失败时给出可直接展示的原因（重复、缺数据源、该类型尚未接入），
 * 前端弹窗不必自己再维护一份规则文案。
 */
@Serializable
data class CardAddResultDto(
    val ok: Boolean,
    val message: String? = null,
)

/** 任务编辑页的数据契约（M5b-C）。`ScheduleRule` 无序列化，映射在 `TaskEditService` 里手工完成 */
@Serializable
data class TaskDto(
    val id: Long,
    val title: String,
    val sourceKey: String,
    /** `MetricBucket` 枚举名 */
    val bucket: String,
    val threshold: Double,
    val weight: Double,
    /** `RemindLevel` 枚举名 */
    val remindLevel: String,
    val doneRemindLevel: String,
    val doneToastEnabled: Boolean,
    val windowOffsetMinutes: Int,
    val ruleId: Long,
    /** `TimeSource` 枚举名 */
    val timeSource: String,
    val enabled: Boolean,
    val schedule: ScheduleDto,
)

/** 生效规则 */
@Serializable
data class ScheduleDto(
    val windows: List<WindowDto>,
    val startDate: String,
    val endDate: String,
    /** `RepeatType` 枚举名 */
    val repeatType: String,
    /** 1=周一 … 7=周日 */
    val weekdays: List<Int>,
    val anchorDay: Int,
    val anchorMonth: Int,
)

/** 一天内的一个时段，单位为当日第几分钟 */
@Serializable
data class WindowDto(val startMinute: Int, val endMinute: Int)

/** 任务可选数据源 */
@Serializable
data class TaskSourceDto(
    val sourceKey: String,
    val displayName: String,
    val groupName: String,
    val buckets: List<BucketDto>,
)

/** 数据源支持的一种量纲 */
@Serializable
data class BucketDto(val name: String, val unit: String, val label: String)

/** 一个应用及其名下的规则 */
@Serializable
data class RuleGroupDto(
    val packageName: String,
    val appLabel: String,
    val rules: List<RuleDto>,
)

/** 一条可关联的采集规则 */
@Serializable
data class RuleDto(
    val id: Long,
    val sourceName: String,
    val bucketName: String,
    val summary: String,
    val keywords: String,
)

/** `panel.task.save` 的结果 */
@Serializable
data class TaskSaveResultDto(
    val ok: Boolean,
    val taskId: Long? = null,
    val message: String? = null,
)

/** `panel.task.markDone` 的结果 */
@Serializable
data class TaskMarkResultDto(
    val ok: Boolean,
    val message: String? = null,
)

/** `panel.task.reevaluate` 的结果 */
@Serializable
data class TaskReevaluateResultDto(val count: Int)

/**
 * 一张图表卡的读数（M5b-D）。
 *
 * [state] 取 `OK` / `CONFIG_ERROR` / `NO_DATA` / `SOURCE_UNAVAILABLE`：
 * 前三者的区别是「改配置 / 等等或换时间窗 / 重新绑定」，
 * 前端按它决定提示文案即可，[message] 里是同一条原因的完整说明。
 */
@Serializable
data class ChartCardDataDto(
    val cardId: String,
    val state: String,
    /** `ChartType` 枚举名 */
    val chartType: String,
    val title: String,
    /** `ChartDensity` 枚举名 */
    val density: String,
    val configError: Boolean,
    val model: ChartModelDto? = null,
    val categories: List<CategoryDto>? = null,
    val ringTarget: Double? = null,
    val message: String? = null,
)

/** 渲染模型。日期逐日铺满，缺口处没有数据点，由前端按断开处理 */
@Serializable
data class ChartModelDto(
    val xLabels: List<String>,
    val series: List<ChartSeriesDto>,
    val leftUnit: String?,
    val rightUnit: String?,
    /** 部分序列失败或读数不可信时的说明 */
    val warnings: List<String>,
    val showLegend: Boolean,
)

/** 一条序列；[axis] 取 LEFT / RIGHT */
@Serializable
data class ChartSeriesDto(
    val label: String,
    val unit: String,
    val axis: String,
    val points: List<ChartPointDto>,
)

/** 序列上的一个点 */
@Serializable
data class ChartPointDto(val date: String, val value: Double)

/** 饼图的一个扇区 */
@Serializable
data class CategoryDto(val label: String, val value: Double)

/**
 * 可画序列（M5b-D）。
 *
 * [displayName] 是选择器里的分组名（插件展示名 / 原生 / 自定义 / 内置）；
 * [sourceKey] 与 [metricKey] 原样写进图表配置；
 * [taskId] 只对需要任务的业务序列有值，配置里必须带上它才算完整。
 */
@Serializable
data class ChartSourceDto(
    val sourceKey: String,
    val displayName: String,
    val metricKey: String,
    val label: String,
    val unit: String,
    val taskId: Long? = null,
)

/** 一张可添加的插件卡片（M5b-E）；[size] 取 `WidgetSize` 枚举名 SMALL / LARGE */
@Serializable
data class PluginWidgetDto(
    val pluginId: String,
    val pluginName: String,
    val widgetId: String,
    val title: String,
    val size: String,
)

/** 插件顶栏/通知卡片（`plugin.header.list`）。 */
@Serializable
data class PluginHeaderCardDto(
    val pluginId: String,
    val pluginName: String,
    val cardId: String,
    val title: String,
    val icon: String,
    val value: String,
    val caption: String? = null,
    val tone: String = "DEFAULT",
    val actionId: String? = null,
    val actionValue: String? = null,
    /** 宿主级入口动作（目前仅 `surface`）与目标地址 */
    val launch: String? = null,
    /** 配合 [launch] 的站内位置，原样透传给 `webPage(route)` */
    val launchRoute: String? = null,
    val error: String? = null,
)

@Serializable
data class PluginHeaderListDto(val cards: List<PluginHeaderCardDto>)

/** `plugin.action` 的结果；[message] 只在插件希望提示用户时有值 */
@Serializable
data class ActionResultDto(
    val ok: Boolean,
    val message: String? = null,
)
