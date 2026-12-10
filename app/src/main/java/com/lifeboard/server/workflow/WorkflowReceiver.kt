package com.lifeboard.server.workflow

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.workDataOf

/**
 * 编排任务到点接收器。
 *
 * 广播里不执行任何动作：采集/同步可能超过广播约 10 秒的上限。
 * 这里只把执行交给 [WorkflowWorker]（精确叫醒 AlarmManager + WorkManager 执行），
 * 进程被杀后 WorkManager 还能恢复。
 *
 * 唯一任务名带上「闹钟计划时刻」：同一触发点的重复广播不会排队两次，
 * 而下一次到点（不同时刻）仍能正常入队。
 */
class WorkflowReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != AndroidWorkflowScheduler.ACTION_RUN) return
        val jobId = intent.getLongExtra(AndroidWorkflowScheduler.EXTRA_JOB_ID, 0L)
        val triggerId = intent.getLongExtra(AndroidWorkflowScheduler.EXTRA_TRIGGER_ID, 0L)
        val atMillis = intent.getLongExtra(AndroidWorkflowScheduler.EXTRA_AT_MILLIS, 0L)
        if (jobId <= 0L || triggerId <= 0L) return

        val app = context.applicationContext
        val request = OneTimeWorkRequestBuilder<WorkflowWorker>()
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .setInputData(
                workDataOf(
                    WorkflowWorker.KEY_JOB_ID to jobId,
                    WorkflowWorker.KEY_TRIGGER_ID to triggerId,
                    WorkflowWorker.KEY_AT_MILLIS to atMillis,
                )
            )
            .build()
        runCatching {
            WorkManager.getInstance(app).enqueueUniqueWork(
                "workflow-$jobId-$triggerId-$atMillis",
                ExistingWorkPolicy.KEEP,
                request,
            )
        }.onFailure { Log.e(TAG, "enqueue workflow $jobId#$triggerId failed", it) }
    }

    private companion object {
        const val TAG = "LifeBoardWorkflow"
    }
}
