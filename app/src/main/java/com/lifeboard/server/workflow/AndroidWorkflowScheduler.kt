package com.lifeboard.server.workflow

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import com.lifeboard.app.rust.RustCoreRuntime
import com.lifeboard.server.platform.AndroidPlatformDependencies
import com.lifeboard.server.remind.RemindScheduler
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * Android 时间调度：向 Rust 核心要「每个启用任务的下一次到点」，登记精确闹钟。
 *
 * 触发计算、节假日与「且」状态都在 Rust；这里只做 Android 平台副作用：
 * 登记/取消闹钟。到点后由 [WorkflowReceiver] 交给 WorkflowWorker 执行。
 *
 * 只登记下一次到点：到点执行完再重算。重复闹钟在改配置、改时区、休眠跨天
 * 之后很难对齐，重算一次反而简单可靠。
 */
class AndroidWorkflowScheduler(context: Context) {

    private val appContext = context.applicationContext

    suspend fun rescheduleAll() = withContext(Dispatchers.IO) {
        val am = alarmManager() ?: return@withContext
        if (!WorkflowBridge.ensureStarted(appContext)) {
            Log.w(TAG, "Rust 核心不可用，跳过任务编排闹钟")
            return@withContext
        }
        val schedule = WorkflowBridge.call("workflow.schedule", JSONObject())
            ?: return@withContext

        // 先取消上一轮登记的全部闹钟，再按最新结果登记
        val prefs = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        prefs.getStringSet(KEY_KEYS, emptySet()).orEmpty().forEach { key ->
            val parts = key.split(':')
            val jobId = parts.getOrNull(0)?.toLongOrNull() ?: return@forEach
            val triggerId = parts.getOrNull(1)?.toLongOrNull() ?: return@forEach
            runCatching { am.cancel(pendingIntent(appContext, jobId, triggerId, 0L)) }
        }

        val registered = mutableSetOf<String>()
        val alarms = schedule.optJSONArray("alarms")
        if (alarms != null) {
            for (index in 0 until alarms.length()) {
                val alarm = alarms.optJSONObject(index) ?: continue
                val jobId = alarm.optLong("jobId", 0L)
                val triggerId = alarm.optLong("triggerId", 0L)
                val atMillis = alarm.optLong("atMillis", 0L)
                if (jobId <= 0L || triggerId <= 0L || atMillis <= 0L) continue
                val ok = runCatching {
                    val pi = pendingIntent(appContext, jobId, triggerId, atMillis)
                    if (RemindScheduler.canScheduleExact(appContext)) {
                        am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMillis, pi)
                    } else {
                        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMillis, pi)
                    }
                    true
                }.getOrElse {
                    Log.e(TAG, "schedule workflow $jobId#$triggerId failed", it)
                    false
                }
                if (ok) registered.add("$jobId:$triggerId")
            }
        }
        prefs.edit().putStringSet(KEY_KEYS, registered).apply()
        Log.i(TAG, "rescheduled ${registered.size} workflow alarms")
    }

    private fun alarmManager(): AlarmManager? =
        appContext.getSystemService(Context.ALARM_SERVICE) as? AlarmManager

    companion object {
        private const val TAG = "LifeBoardWorkflow"
        private const val PREFS = "workflow_alarms"
        private const val KEY_KEYS = "keys"

        /** 到点广播；只由本应用的 AlarmManager 发出，receiver 不导出 */
        const val ACTION_RUN = "com.lifeboard.action.RUN_WORKFLOW"
        const val EXTRA_JOB_ID = "job_id"
        const val EXTRA_TRIGGER_ID = "trigger_id"
        const val EXTRA_AT_MILLIS = "at_millis"

        fun pendingIntent(
            context: Context,
            jobId: Long,
            triggerId: Long,
            atMillis: Long,
        ): PendingIntent {
            val intent = Intent(context, WorkflowReceiver::class.java).apply {
                action = ACTION_RUN
                putExtra(EXTRA_JOB_ID, jobId)
                putExtra(EXTRA_TRIGGER_ID, triggerId)
                putExtra(EXTRA_AT_MILLIS, atMillis)
                data = Uri.parse("lifeboard://workflow/$jobId/$triggerId")
            }
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            return PendingIntent.getBroadcast(context, 0, intent, flags)
        }

        /** 取消全部已登记的编排闹钟（清空任务或关闭功能时用） */
        fun cancelAll(context: Context) {
            val app = context.applicationContext
            val am = app.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            prefs.getStringSet(KEY_KEYS, emptySet()).orEmpty().forEach { key ->
                val parts = key.split(':')
                val jobId = parts.getOrNull(0)?.toLongOrNull() ?: return@forEach
                val triggerId = parts.getOrNull(1)?.toLongOrNull() ?: return@forEach
                runCatching { am.cancel(pendingIntent(app, jobId, triggerId, 0L)) }
            }
            prefs.edit().remove(KEY_KEYS).apply()
        }
    }
}

/**
 * 任务编排的 Rust 桥调用。
 *
 * 与 [com.lifeboard.server.plugin.js.AndroidPluginTaskBridge] 同一思路：
 * 走通用桥方法，不为两个平台调用再生成一版 UniFFI 绑定。
 */
internal object WorkflowBridge {

    /** 进程可能在任意时刻被拉起，调用前必须确保核心已启动。 */
    fun ensureStarted(context: Context): Boolean = runCatching {
        RustCoreRuntime.ensureStarted(
            context.applicationContext,
            AndroidPlatformDependencies.forProcess(context.applicationContext),
        )
    }.getOrDefault(false)

    /** 返回 `result` 对象；核心不可用或业务失败返回 null。 */
    fun call(method: String, params: JSONObject): JSONObject? {
        val raw = RustCoreRuntime.call(method, params.toString()) ?: return null
        val envelope = runCatching { JSONObject(raw) }.getOrNull() ?: return null
        if (!envelope.optBoolean("ok", false)) {
            Log.e(TAG, "$method 失败：${envelope.optJSONObject("error")?.optString("message")}")
            return null
        }
        return envelope.optJSONObject("result")
    }

    private const val TAG = "LifeBoardWorkflow"
}
