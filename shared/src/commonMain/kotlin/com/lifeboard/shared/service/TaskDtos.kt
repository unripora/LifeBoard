package com.lifeboard.shared.service

import kotlinx.serialization.Serializable

/**
 * `app.tasks` 的返回结构（S1）。
 *
 * 任务中心只用于展示「现在有没有活干、刚才干完什么」，不做持久化，
 * 所以这里只是把进程内快照原样交给前端，没有分页与筛选。
 */
@Serializable
data class BackgroundTasksDto(
    val tasks: List<BackgroundTaskDto>,
)

/**
 * 一条后台任务。
 *
 * @param startedAt 毫秒时间戳；前端换算成「刚刚 / 3 分钟前」
 * @param finishedAt 未结束时为 null
 * @param error 非 null 表示这次失败，列表里标红并展示原因
 */
@Serializable
data class BackgroundTaskDto(
    val id: Long,
    val title: String,
    val detail: String,
    val startedAt: Long,
    val finishedAt: Long?,
    val running: Boolean,
    val error: String?,
)
