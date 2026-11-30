package com.lifeboard.shared.service

import kotlinx.serialization.Serializable

/**
 * 规则页与规则编辑页的数据契约（S3）。
 *
 * 字段口径以 `RulesScreen` / `RuleEditScreen` 为准：列表按应用分组，
 * 编辑页字段与 `RuleEditUiState` 一一对应。前端不维护任何业务判断，
 * 「今日计数」「授权状态」「数据源可选项」都由宿主算好再下发。
 */
@Serializable
data class RulesPageDto(
    val listenerEnabled: Boolean,
    val captureEnabled: Boolean,
    val ruleCount: Int,
    val enabledCount: Int,
    val sources: List<RuleSourceOptionDto>,
    val groups: List<RuleAppGroupDto>,
)

/** 可被规则引用的数据源（内置 / 自建 / 插件） */
@Serializable
data class RuleSourceOptionDto(
    val key: String,
    val displayName: String,
    val bucket: String,
    val unit: String,
    val isCustom: Boolean,
    val isPlugin: Boolean,
)

/** 一个应用及其名下的规则 */
@Serializable
data class RuleAppGroupDto(
    val packageName: String,
    val appLabel: String,
    val todayTotal: Double,
    val rules: List<RuleRowDto>,
)

/** 规则列表中的一行 */
@Serializable
data class RuleRowDto(
    val id: Long,
    val sourceKey: String,
    val sourceName: String,
    val bucket: String,
    /** 关键词 / 排除词 / 时间正则的摘要 */
    val conditionSummary: String,
    /** 重复周期与时段的一句话摘要 */
    val scheduleSummary: String,
    /** 今日计数；源不可解析时为 null，前端显示「—」 */
    val todayCount: Double?,
    val enabled: Boolean,
)

/** 规则编辑页「选择应用」的候选 */
@Serializable
data class RuleAppDto(
    val key: String,
    val label: String,
    val detail: String,
)

/**
 * `rules.edit` 的返回：编辑页初值。
 *
 * [sources] 与 [apps] 一起下发，编辑页不必再单独拉一次；
 * [warning] 非空表示数据源已不可解析，界面提示但不阻止用户重新选择。
 */
@Serializable
data class RuleEditDto(
    val id: Long,
    val packageName: String,
    val appLabel: String,
    val sourceKey: String,
    val bucket: String,
    val includeKeywords: String,
    val excludeKeywords: String,
    val timeRegex: String,
    val windows: List<WindowDto>,
    val startDate: String,
    val endDate: String,
    val repeatType: String,
    val weekdays: List<Int>,
    val anchorDay: Int,
    val anchorMonth: Int,
    val dailyOnce: Boolean,
    val enabled: Boolean,
    val sources: List<RuleSourceOptionDto>,
    val apps: List<RuleAppDto>,
    val warning: String? = null,
)

/** `rules.save` 的入参；字段与 [RuleEditDto] 对应，缺少 id 表示新建 */
@Serializable
data class RuleSaveRequestDto(
    val id: Long = 0L,
    val packageName: String,
    val sourceKey: String,
    val bucket: String = "FLAG",
    val includeKeywords: String = "",
    val excludeKeywords: String = "",
    val timeRegex: String = "",
    val windows: List<WindowDto> = emptyList(),
    val startDate: String = "",
    val endDate: String = "",
    val repeatType: String = "DAILY",
    val weekdays: List<Int> = emptyList(),
    val anchorDay: Int = 1,
    val anchorMonth: Int = 1,
    val dailyOnce: Boolean = true,
    val enabled: Boolean = true,
)

/** `rules.save` 的结果；失败时 [message] 可直接展示 */
@Serializable
data class RuleSaveResultDto(
    val ok: Boolean,
    val ruleId: Long? = null,
    val message: String? = null,
)

/** `rules.source.create` 的结果 */
@Serializable
data class RuleSourceCreateResultDto(
    val ok: Boolean,
    val message: String? = null,
)

/** `rules.permissions.refresh` 的结果；桌面端两项恒为 false */
@Serializable
data class RulePermissionsDto(
    val listenerEnabled: Boolean,
    val captureEnabled: Boolean,
    val channelReady: Boolean,
)
