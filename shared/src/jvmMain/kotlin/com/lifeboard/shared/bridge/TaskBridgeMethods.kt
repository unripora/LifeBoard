package com.lifeboard.shared.bridge

import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.service.BackgroundTasksDto
import com.lifeboard.shared.task.TaskCenter
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * 后台任务的桥方法注册（S1）。
 *
 * 读快照 + 取消一个任务。取消只置标志，由任务在下一个挂起点退出；
 * id 来自 `app.tasks` 的快照，前端不负责发起任务。
 */
internal fun BridgeDispatcher.registerTaskMethods(services: ApplicationServices) {
    register(BridgeContract.APP_TASKS) {
        BridgeJson.encodeToJsonElement(
            BackgroundTasksDto.serializer(),
            services.backgroundTasks(),
        )
    }
    register(BridgeContract.APP_TASK_CANCEL) { params ->
        val taskId = params.requireLong("taskId")
        buildJsonObject { put("ok", TaskCenter.cancel(taskId)) }
    }
}
