package com.lifeboard.server.workflow

import android.content.Context
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.lifeboard.server.platform.AndroidNotifier
import com.lifeboard.shared.platform.NotificationRequest
import com.lifeboard.server.plugin.js.JsPluginLoader
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * 编排任务执行体。
 *
 * 执行、串行、失败即停、运行记录与「任务链」事件都在 Rust 核心内完成；
 * Worker 只负责：等插件扫描完成 → 调 `workflow.trigger` → 开始/结束提醒 → 重排下一次闹钟。
 *
 * 为什么要等 `JsPluginLoader.awaitFirstScan`：WorkManager 可能在没有 Activity 的
 * 进程里拉起本 Worker，此时插件注册表为空，执行会变成「一个插件都没有」。
 */
class WorkflowWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val jobId = inputData.getLong(KEY_JOB_ID, 0L)
        val triggerId = inputData.getLong(KEY_TRIGGER_ID, 0L)
        if (jobId <= 0L || triggerId <= 0L) return@withContext Result.success()

        runCatching { JsPluginLoader.awaitFirstScan(applicationContext) }
            .onFailure { Log.e(TAG, "确保插件扫描失败", it) }

        if (!WorkflowBridge.ensureStarted(applicationContext)) {
            Log.e(TAG, "Rust 核心不可用，任务 $jobId 将重试")
            // AlarmManager 的这次闹钟已消费；若成功返回且不重排，会永久丢失本轮执行。
            // 让 WorkManager 按退避策略重试，核心恢复后再执行并重排下一次闹钟。
            return@withContext Result.retry()
        }

        val job = WorkflowBridge.call("workflow.get", JSONObject().put("id", jobId))
        val name = job?.optString("name").orEmpty().ifBlank { "任务 #$jobId" }
        val startLevel = job?.optInt("remindLevel", 0) ?: 0
        val finishLevel = job?.optInt("finishRemindLevel", 0) ?: 0

        if (startLevel > 0) {
            notify(jobId, "开始执行「$name」", startLevel >= 2)
        }

        val result = WorkflowBridge.call(
            "workflow.trigger",
            JSONObject()
                .put("jobId", jobId)
                .put("triggerId", triggerId)
                .put("atMillis", inputData.getLong(KEY_AT_MILLIS, 0L)),
        )
        val ok = result?.optBoolean("ok", false) ?: false
        val message = result?.optString("message").orEmpty()
        if (finishLevel > 0) {
            val body = if (ok) {
                "「$name」执行完成"
            } else {
                "「$name」执行失败：${message.ifBlank { "原因未知" }}"
            }
            notify(jobId, body, finishLevel >= 2)
        }

        // 兜底重排：正常情况下由闹钟到点后再算下一次；
        // 这里再排一次，避免执行失败导致后续触发丢失。
        runCatching { AndroidWorkflowScheduler(applicationContext).rescheduleAll() }
            .onFailure { Log.e(TAG, "执行后重排失败", it) }
        Result.success()
    }

    private suspend fun notify(jobId: Long, body: String, important: Boolean) {
        runCatching {
            AndroidNotifier(applicationContext).notify(
                NotificationRequest(
                    id = ("workflow-$jobId").hashCode(),
                    title = "任务编排",
                    body = body,
                    channelId = CHANNEL_ID,
                    important = important,
                )
            )
        }.onFailure { Log.e(TAG, "发送编排提醒失败", it) }
    }

    companion object {
        const val KEY_JOB_ID = "job_id"
        const val KEY_TRIGGER_ID = "trigger_id"
        const val KEY_AT_MILLIS = "at_millis"

        private const val TAG = "LifeBoardWorkflow"
        private const val CHANNEL_ID = "workflow"
    }
}
