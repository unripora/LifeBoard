package com.lifeboard.shared.bridge

import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.service.BackgroundTasksDto

/**
 * `app.tasks` 的桥方法注册（S1）。
 *
 * 只读查询：任务中心的状态只用于展示，写操作由各自业务入口发起，
 * 这里不提供「取消任务」之类的入口，避免前端拿到本不该由它控制的句柄。
 */
internal fun BridgeDispatcher.registerTaskMethods(services: ApplicationServices) {
    register(BridgeContract.APP_TASKS) {
        BridgeJson.encodeToJsonElement(
            BackgroundTasksDto.serializer(),
            services.backgroundTasks(),
        )
    }
}
