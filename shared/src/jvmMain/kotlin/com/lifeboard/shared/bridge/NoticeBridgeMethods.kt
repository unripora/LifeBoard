package com.lifeboard.shared.bridge

import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.service.IpcDebugDto
import com.lifeboard.shared.service.NoticeDebugPageDto
import com.lifeboard.shared.service.NoticeMatchResultDto
import kotlinx.serialization.json.JsonPrimitive

/**
 * `notice.*` 与 `app.ipc.debug` 的桥方法注册（1.2）。
 *
 * 这两块是原有的 Android 调试页迁移到 Web 后的数据入口：只做
 * 「解码参数 → 调服务 → 编码结果」，匹配判定与降级都在
 * [com.lifeboard.shared.service.DiagnosticsService]。
 */
internal fun BridgeDispatcher.registerNoticeMethods(services: ApplicationServices) {
    register(BridgeContract.NOTICE_DEBUG_PAGE) { params ->
        val limit = params.optionalLong("limit")?.toInt() ?: DEFAULT_RAW_LIMIT
        BridgeJson.encodeToJsonElement(
            NoticeDebugPageDto.serializer(),
            services.noticeDebugPage(limit),
        )
    }

    register(BridgeContract.NOTICE_RAW_CLEAR) {
        JsonPrimitive(services.noticeClearRaws())
    }

    register(BridgeContract.NOTICE_MATCH_TEST) { params ->
        val result = services.noticeMatchTest(
            packageName = params.requireString("packageName"),
            content = params.optionalString("content").orEmpty(),
        )
        BridgeJson.encodeToJsonElement(NoticeMatchResultDto.serializer(), result)
    }

    register(BridgeContract.APP_IPC_DEBUG) { params ->
        val result = services.ipcDebug(params.optionalString("action") ?: ACTION_STATUS)
        BridgeJson.encodeToJsonElement(IpcDebugDto.serializer(), result)
    }
}

/** 与前端展示上限一致：默认最近 30 条原始流水 */
private const val DEFAULT_RAW_LIMIT = 30

private const val ACTION_STATUS = "status"
