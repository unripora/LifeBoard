package com.lifeboard.shared.service

import kotlinx.serialization.Serializable

/**
 * 提醒自检页的数据契约（S5）。
 *
 * 页面是自检工具而不是正式任务管理：权限状态、当前任务与三档测试入口。
 */
@Serializable
data class RemindStatusDto(
    val permissions: List<RemindPermissionDto>,
    val tasks: List<RemindTaskDto>,
)

/** 一项提醒权限；桌面端缺少系统权限模型时整组为空 */
@Serializable
data class RemindPermissionDto(
    val key: String,
    val title: String,
    val description: String,
    val granted: Boolean,
    val required: Boolean,
)

/** 当前启用任务的一行 */
@Serializable
data class RemindTaskDto(
    val id: Long,
    val title: String,
    /** 已格式化的档位名：不提醒 / 弱提醒 / 强提醒 */
    val level: String,
    val threshold: Double,
)

/** `remind.test` 的结果；[message] 可直接展示 */
@Serializable
data class RemindActionResultDto(
    val ok: Boolean,
    val message: String,
)
