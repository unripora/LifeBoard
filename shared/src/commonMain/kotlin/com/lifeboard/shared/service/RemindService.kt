package com.lifeboard.shared.service

import com.lifeboard.core.model.RemindLevel
import com.lifeboard.core.model.SourceType
import com.lifeboard.core.model.TaskConfig
import com.lifeboard.core.model.builtinRef
import com.lifeboard.plugin.api.MetricBucket
import com.lifeboard.shared.platform.RemindBackend
import com.lifeboard.shared.platform.remindLevelName
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * 提醒自检页服务（S5）。
 *
 * 薄封装 [RemindBackend]：与 `RemindTestViewModel` 同一套动作（建三档测试任务、
 * 立即触发、清理），但不持状态与日志——桥是「一次请求一次响应」，
 * 每一步的结果直接回给前端，由前端累积日志。
 *
 * 测试任务的阈值固定 999，保证「永远不达成」，随时可以触发提醒而不用造数据。
 *
 * @param backend 平台提醒能力；未装配时所有动作返回「当前平台没有此能力」
 */
class RemindService(
    private val backend: RemindBackend? = null,
) {

    /** 对应桥方法 `remind.status` */
    suspend fun status(): RemindStatusDto {
        val target = backend
            ?: return RemindStatusDto(permissions = emptyList(), tasks = emptyList())
        val permissions = runCatching { withContext(Dispatchers.Default) { target.checkPermissions() } }
            .getOrDefault(emptyList())
            .map {
                RemindPermissionDto(
                    key = it.key,
                    title = it.title,
                    description = it.description,
                    granted = it.granted,
                    required = it.required,
                )
            }
        val tasks = runCatching { withContext(Dispatchers.Default) { target.listTasks() } }
            .getOrDefault(emptyList())
            .map {
                RemindTaskDto(
                    id = it.id,
                    title = it.title,
                    level = remindLevelName(it.remindLevel),
                    threshold = it.threshold,
                )
            }
        return RemindStatusDto(permissions = permissions, tasks = tasks)
    }

    /**
     * 对应桥方法 `remind.test`。
     *
     * @param action `create` 建测试任务（配合 [level]）、`trigger` 立即触发（配合 [taskId]）、
     *   `clear` 清理测试任务
     */
    suspend fun test(action: String, level: String?, taskId: Long?): RemindActionResultDto {
        val target = backend
            ?: return RemindActionResultDto(ok = false, message = "当前平台没有提醒能力")
        return runCatching {
            withContext(Dispatchers.Default) {
                when (action) {
                    "create" -> createTestTask(target, parseLevel(level))
                    "trigger" -> {
                        if (taskId == null) {
                            RemindActionResultDto(false, "缺少要触发的任务")
                        } else {
                            val message = target.evaluateAndRemind(taskId)
                            if (message == null) {
                                RemindActionResultDto(false, "任务 #$taskId 不存在")
                            } else {
                                RemindActionResultDto(true, message)
                            }
                        }
                    }
                    "clear" -> clearTestTasks(target)
                    else -> RemindActionResultDto(false, "未知操作：$action")
                }
            }
        }.getOrElse { RemindActionResultDto(false, it.message ?: "提醒操作失败") }
    }

    private suspend fun createTestTask(
        backend: RemindBackend,
        level: RemindLevel,
    ): RemindActionResultDto {
        val title = "测试·${remindLevelName(level)}"
        val id = backend.createTask(
            TaskConfig(
                title = title,
                source = builtinRef(SourceType.SCREEN_TIME),
                metricBucket = MetricBucket.DURATION_MINUTES,
                threshold = 999.0,
                remindLevel = level,
                windowStartMinute = 0,
                windowEndMinute = 24 * 60 - 1,
            ),
        )
        // 建完立刻注册闹钟，与正式任务编辑链路保持一致
        backend.rescheduleAll()
        return RemindActionResultDto(true, "已创建任务 #$id「$title」，闹钟已重排")
    }

    private suspend fun clearTestTasks(backend: RemindBackend): RemindActionResultDto {
        val testTasks = backend.listTasks().filter { it.title.startsWith("测试·") }
        testTasks.forEach {
            backend.deleteTask(it.id)
            backend.cancelTask(it.id)
        }
        return RemindActionResultDto(true, "已清理 ${testTasks.size} 个测试任务")
    }

    private fun parseLevel(raw: String?): RemindLevel =
        RemindLevel.entries.firstOrNull { it.name == raw?.uppercase() } ?: RemindLevel.WEAK
}
