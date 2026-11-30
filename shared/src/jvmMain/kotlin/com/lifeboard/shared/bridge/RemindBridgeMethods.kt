package com.lifeboard.shared.bridge

import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.service.RemindActionResultDto
import com.lifeboard.shared.service.RemindStatusDto

/**
 * `remind.*` 的桥方法注册（S5）。
 *
 * 测试动作的日志由前端累积：桥每次只回一条结果，不维护跨请求状态。
 */
internal fun BridgeDispatcher.registerRemindMethods(services: ApplicationServices) {
    register(BridgeContract.REMIND_STATUS) {
        BridgeJson.encodeToJsonElement(RemindStatusDto.serializer(), services.remindStatus())
    }

    register(BridgeContract.REMIND_TEST) { params ->
        val result: RemindActionResultDto = services.remindTest(
            action = params.requireString("action"),
            level = params.optionalString("level"),
            taskId = params.optionalLong("taskId"),
        )
        BridgeJson.encodeToJsonElement(RemindActionResultDto.serializer(), result)
    }
}
