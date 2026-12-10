package com.lifeboard.server.collect

import android.content.ContentValues
import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.lifeboard.core.ipc.LifeBoardContract
import com.lifeboard.core.model.MetricRecord
import com.lifeboard.core.util.Dates
import com.lifeboard.plugin.api.SourceRef
import com.lifeboard.server.ipc.MetricWriter
import com.lifeboard.server.plugin.LoadedPlugin
import com.lifeboard.server.plugin.js.JsPluginLoader
import com.lifeboard.server.source.SourceProviderRegistry
import com.lifeboard.shared.log.AppLogger
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException

/**
 * 插件声明的后台采集周期（manifest `schedule`）。
 *
 * 每个声明了 `schedule` 的插件注册一条唯一周期任务，只采集该插件自己的
 * 数据源（按 `SourceRef.Plugin.pluginId` 过滤），不改动其它源。
 *
 * ## 为什么复用 SourceProviderRegistry
 *
 * 手动/每日聚合已经通过注册表拿到插件采集器；这里再走同一入口，
 * 保证「定时采集」与「手动采集」落到同一套适配器与健康度，
 * 不会出现两套行为。
 *
 * ## 周期下限
 *
 * WorkManager 不接受低于 15 分钟的周期任务；manifest 解析已拒绝越界值，
 * 这里再兜一次 `coerceAtLeast(15)`，防止旧包绕过解析。
 */
class PluginScheduleWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val pluginId = inputData.getString(KEY_PLUGIN_ID) ?: return Result.failure()
        // Worker 可能在应用初始化扫描插件之前被拉起，先等一次扫描
        runCatching { JsPluginLoader.awaitFirstScan(applicationContext) }
            .onFailure { AppLogger.warn("定时采集等待插件扫描失败：${it.message.orEmpty()}") }

        val providers = SourceProviderRegistry.providers().filter { provider ->
            (provider.source as? SourceRef.Plugin)?.pluginId == pluginId
        }
        if (providers.isEmpty()) return Result.success()

        val date = Dates.today().toString()
        var ok = true
        providers.forEach { provider ->
            val source = provider.factory(applicationContext)
            val records = try {
                source.collect(date)
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Throwable) {
                AppLogger.warn("插件定时采集失败：$pluginId/${provider.source.key}：${error.message.orEmpty()}")
                ok = false
                emptyList()
            }
            records.forEach(::writeMetric)
        }
        return if (ok) Result.success() else Result.retry()
    }

    private fun writeMetric(record: MetricRecord) {
        MetricWriter.write(
            applicationContext,
            LifeBoardContract.PATH_METRIC,
            ContentValues().apply {
                put(LifeBoardContract.COL_SOURCE_TYPE, record.source.key)
                put(LifeBoardContract.COL_DATE, record.date)
                put(LifeBoardContract.COL_BUCKET, record.bucket.name)
                put(LifeBoardContract.COL_VALUE, record.value)
                put(LifeBoardContract.COL_INSTANCE_ID, record.instanceId)
            },
        )
    }

    companion object {
        private const val KEY_PLUGIN_ID = "pluginId"
        private const val WORK_PREFIX = "plugin_schedule_"
        private const val PREFS = "plugin_schedule"
        private const val PREF_IDS = "pluginIds"
        private const val MIN_INTERVAL_MINUTES = 15L

        /**
         * 按当前扫描结果注册/取消周期任务。
         *
         * 用 SharedPreferences 记录上一轮 id：卸载、撤销信任、删除 `schedule`
         * 之后，旧的唯一任务必须被取消，否则会继续拉起一个已不存在的插件。
         */
        fun sync(context: Context, loaded: List<LoadedPlugin>) {
            val appContext = context.applicationContext
            val wanted = loaded
                .filter { it.trusted }
                .mapNotNull { plugin ->
                    plugin.archive.schedule?.let { plugin.pluginId to it }
                }
                .toMap()

            val previous = prefs(appContext).getStringSet(PREF_IDS, emptySet()).orEmpty()
            (previous - wanted.keys).forEach { pluginId ->
                WorkManager.getInstance(appContext).cancelUniqueWork(WORK_PREFIX + pluginId)
            }
            wanted.forEach { (pluginId, schedule) ->
                val request = PeriodicWorkRequestBuilder<PluginScheduleWorker>(
                    schedule.intervalMinutes.toLong().coerceAtLeast(MIN_INTERVAL_MINUTES),
                    TimeUnit.MINUTES,
                )
                    .setConstraints(
                        Constraints.Builder()
                            .setRequiredNetworkType(
                                if (schedule.requiresNetwork) {
                                    NetworkType.CONNECTED
                                } else {
                                    NetworkType.NOT_REQUIRED
                                },
                            )
                            .build(),
                    )
                    .setInputData(workDataOf(KEY_PLUGIN_ID to pluginId))
                    .build()
                WorkManager.getInstance(appContext).enqueueUniquePeriodicWork(
                    WORK_PREFIX + pluginId,
                    ExistingPeriodicWorkPolicy.UPDATE,
                    request,
                )
            }
            prefs(appContext).edit().putStringSet(PREF_IDS, wanted.keys).apply()
        }

        private fun prefs(context: Context) =
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    }
}
