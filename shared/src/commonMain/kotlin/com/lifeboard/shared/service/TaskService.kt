package com.lifeboard.shared.service

import com.lifeboard.shared.task.BackgroundTask
import com.lifeboard.shared.task.TaskCenter
import kotlinx.coroutines.flow.StateFlow

/**
 * 后台任务快照（S1）。
 *
 * ## 为什么直接读 TaskCenter
 *
 * 任务由插件同步、数据导入等分散在各处的地方登记，只有 [TaskCenter]
 * 这一份进程级单例能拿到全集。这里不再复制状态，只做「快照 → DTO」，
 * 避免两处各维护一份列表后出现「环在转、列表却是空的」。
 *
 * @param tasks 可注入以便测试；默认接进程级任务中心
 */
class TaskService(
    private val tasks: StateFlow<List<BackgroundTask>> = TaskCenter.tasks,
) {

    /** 对应桥方法 `app.tasks` */
    fun snapshot(): BackgroundTasksDto =
        BackgroundTasksDto(tasks = tasks.value.map { it.toDto() })
}

private fun BackgroundTask.toDto(): BackgroundTaskDto = BackgroundTaskDto(
    id = id,
    title = title,
    detail = detail,
    startedAt = startedAt,
    finishedAt = finishedAt,
    running = running,
    error = error,
)
