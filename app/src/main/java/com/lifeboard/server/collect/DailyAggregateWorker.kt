package com.lifeboard.server.collect

import android.content.ContentValues
import android.content.Context
import android.util.Log
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkInfo
import androidx.work.WorkerParameters
import com.lifeboard.core.ipc.LifeBoardContract
import com.lifeboard.core.model.MetricRecord
import com.lifeboard.core.model.builtinRef
import com.lifeboard.plugin.api.SourceRef
import com.lifeboard.core.model.SourceType
import com.lifeboard.core.source.ScreenTimeSource
import com.lifeboard.core.util.Dates
import com.lifeboard.server.db.DatabaseProviders
import com.lifeboard.server.health.SourceHealthChecker
import com.lifeboard.server.ipc.MetricWriter
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.server.plugin.js.JsPluginLoader
import com.lifeboard.server.source.SourceProviderRegistry
import com.lifeboard.shared.repository.model.AppUsageRecord
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import java.time.LocalDate
import java.util.concurrent.TimeUnit

/**
 * 每日聚合 Worker（M1.3）。
 *
 * 每天 00:05 跑一次，写两件事：
 * 1. 把**昨天**的屏幕时长定稿写入 `metric` 表（昨天的数据在 0 点后就不再变化，可安全定稿）
 * 2. 顺带刷新**今天**的数据，让凌晨打开面板时也有值
 *
 * 同时刷新 `source_health` 里全部数据源的健康度，未授权时面板能直接看到断源原因，
 * 而不是傻等一个 0。
 */
class DailyAggregateWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val today = Dates.today()
        val yesterday = today.minusDays(1)

        // WorkManager 可能在应用初始化扫描插件之前就拉起本进程。
        // 不先等一次扫描，注册表就是空的，插件会被静默跳过（界面看着正常、数据不动）
        runCatching { JsPluginLoader.awaitFirstScan(applicationContext) }
            .onFailure { AppLogger.error("确保插件扫描失败", it) }

        // 每次聚合都刷新全部数据源的健康度，而不只是屏幕时长：
        // 通知使用权可能在两次聚合之间被系统回收，早发现早提示。
        runCatching { SourceHealthChecker.persist(applicationContext) }
            .onFailure { AppLogger.error("刷新数据源健康度失败", it) }

        // 实例化入口走注册表：Worker 里不出现任何具体采集器类名，
        // 将来新增源（含插件）只需要在注册表登记，这里一行都不用改
        val screenTime = SourceProviderRegistry
            .create(applicationContext, builtinRef(SourceType.SCREEN_TIME))
            as? ScreenTimeSource
        if (screenTime == null) {
            AppLogger.error("屏幕时长数据源未注册")
            return Result.failure()
        }

        var ok = true
        if (screenTime.hasPermission()) {
            ok = collectInto(screenTime, yesterday) && ok
            ok = collectInto(screenTime, today) && ok
        } else {
            // 未授权只跳过屏幕时长本身，**不能提前 return**：
            // 小米健康等其它源不依赖这个权限，提前返回会把它们一起停掉，
            // 表现为「没开使用情况访问权，步数睡眠也全没了」。
            AppLogger.warn("未授予使用情况访问权，本次只跳过屏幕时长")
        }

        // 其它主动源（含插件）由注册表派发，与屏幕时长互不影响：失败只影响自己，不拖累整体
        val registeredOk = collectRegistered(today, yesterday)
        return if (ok && registeredOk) Result.success() else Result.retry()
    }

    /**
     * 跑一遍注册表里除屏幕时长之外的主动拉取源。
     *
     * 屏幕时长在上面单独处理，因为它还带分应用明细（[writeAppUsage]），
     * 那份逻辑不属于通用采集契约，硬塞进注册表会让每个源都被迫实现它。
     *
     * 登录态缺失时直接跳过（用户还没配过账号，不是错误），
     * 其它异常只记日志——这些都属于可选数据源，不该让整个聚合任务失败重试。
     *
     * @return 是否**所有**源都采集成功。任一源抛错即为 false：
     *   手动同步需要靠这个返回值区分「真的拿到数据」与「插件报错了但任务正常结束」，
     *   后者若也算成功，界面就会在采集失败时显示「同步完成」。
     */
    private suspend fun collectRegistered(today: LocalDate, yesterday: LocalDate): Boolean {
        var allOk = true
        SourceProviderRegistry.providers()
            .filter { it.source.key != builtinRef(SourceType.SCREEN_TIME).key }
            .forEach { provider ->
                val source = provider.factory(applicationContext)
                // 昨天的数据已定稿，今天的数据会随白天推进持续更新，两者都刷
                listOf(yesterday, today).forEach { day ->
                    runCatching {
                        source.collect(day.toString()).forEach { writeMetric(it) }
                    }.onFailure {
                        allOk = false
                        AppLogger.warn("采集 ${provider.source.key} 失败（$day）：${it.message.orEmpty()}")
                    }
                }
            }
        return allOk
    }

    private suspend fun collectInto(source: ScreenTimeSource, day: LocalDate): Boolean {
        val date = day.toString()
        val records = runCatching { source.collect(date) }.getOrElse {
            AppLogger.error("屏幕时长采集失败：$date", it)
            return false
        }
        records.forEach { writeMetric(it) }
        writeAppUsage(source, day)
        AppLogger.info("已聚合 $date：${records.joinToString { "${it.bucket}=${it.value}" }}")
        return true
    }

    /**
     * 落库当天各应用的使用时长。
     *
     * 与总时长同一时刻采集：两者来自同一份系统汇总，
     * 分开采会出现「总分和明细加起来对不上」的困惑。
     * 用 (date, packageName) 做主键覆盖写，重复采集天然幂等。
     */
    private suspend fun writeAppUsage(source: ScreenTimeSource, day: LocalDate) {
        runCatching {
            val context = applicationContext
            val perApp = source.queryPerAppMinutes(day)
            if (perApp.isEmpty()) return@runCatching
            val store = DatabaseProviders.metricStore(context)
            val date = day.toString()
            // 先清当天再整批写：系统汇总里被合并掉的旧包名不会残留
            store.deleteAppUsageByDate(date)
            store.saveAppUsage(
                perApp.map { (pkg, minutes) ->
                    AppUsageRecord(
                        date = date,
                        packageName = pkg,
                        minutes = minutes,
                        label = appLabel(context, pkg),
                    )
                },
            )
            // 只留最近 14 天，分应用数据每天几十行，不清会一直涨
            store.trimAppUsageBefore(day.minusDays(APP_USAGE_KEEP_DAYS).toString())
        }.onFailure { AppLogger.warn("写入分应用用量失败：$day") }
    }

    /** 应用展示名，取不到就退回包名，不让一条查名失败拖垮整批写入 */
    private fun appLabel(context: Context, pkg: String): String = runCatching {
        val pm = context.packageManager
        pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
    }.getOrDefault(pkg)

    private fun writeMetric(record: MetricRecord) {
        MetricWriter.write(
            applicationContext,
            LifeBoardContract.PATH_METRIC,
            ContentValues().apply {
                // 落库键统一由 SourceRef 生成：内置源是枚举名、自建源 CUSTOM_{id}、插件源 PLUGIN_{id}:{metric}，
                // 各处自行拼接是历史上数据对不上的根因
                put(LifeBoardContract.COL_SOURCE_TYPE, record.source.key)
                put(LifeBoardContract.COL_DATE, record.date)
                put(LifeBoardContract.COL_BUCKET, record.bucket.name)
                put(LifeBoardContract.COL_VALUE, record.value)
                // 实例必须随指标一起落库：只写 sourceKey 会让两个账号的数据互相覆盖
                put(LifeBoardContract.COL_INSTANCE_ID, record.instanceId)
            },
        )
    }

    companion object {
        private const val TAG = "LifeBoardAggregate"
        private const val WORK_NAME = "lifeboard_daily_aggregate"

        /** 分应用用量保留天数：够用户回看最近两周，又不至于无限增长 */
        private const val APP_USAGE_KEEP_DAYS = 14L

        /**
         * 注册聚合任务，周期取自 [CollectionPrefs]。
         *
         * 用 [ExistingPeriodicWorkPolicy.UPDATE] 而不是 KEEP：改了这个 Worker 的实现后
         * 重新注册能直接生效，不会被旧的已存在任务挡住。
         *
         * 周期口径：
         * - 每天：初始延迟设为「距下一个 00:05」，让首次在预期的日切时刻跑
         * - 其它周期：不设固定初始延迟，按所选间隔运行
         * - 关闭：直接取消唯一任务，不能留着旧任务继续跑
         *
         * 启动和开机恢复都走这里读同一份偏好，所以用户关掉之后
         * 不会因为重启又被悄悄重新启用。
         */
        fun schedule(context: Context) {
            val interval = CollectionPrefs.interval(context)
            if (!interval.enabled) {
                cancelSchedule(context)
                return
            }

            val builder = PeriodicWorkRequestBuilder<DailyAggregateWorker>(
                interval.minutes,
                TimeUnit.MINUTES,
            ).setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.NOT_REQUIRED)
                    .build(),
            )
            // 只有「每天」需要对齐到 00:05；其它间隔对齐反而会让用户等了半天还没跑过
            if (interval == RefreshInterval.DAILY) {
                builder.setInitialDelay(initialDelayMinutes(), TimeUnit.MINUTES)
            }

            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                WORK_NAME,
                ExistingPeriodicWorkPolicy.UPDATE,
                builder.build(),
            )
            AppLogger.info("自动刷新已注册，周期 ${interval.minutes} 分钟")
        }

        /** 取消周期刷新；手动 [collectNow] 不受影响 */
        fun cancelSchedule(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(WORK_NAME)
            AppLogger.info("自动刷新已取消")
        }

        /** 距离下一个 00:05 还有多少分钟 */
        private fun initialDelayMinutes(): Long {
            val now = java.time.LocalDateTime.now()
            val next = now.toLocalDate().plusDays(1).atTime(0, 5)
            val minutes = java.time.Duration.between(now, next).toMinutes()
            return minutes.coerceIn(1, 24 * 60)
        }

        /** 立即跑一次，用于面板手动刷新或首次授权后立即出数 */
        fun runNow(context: Context) {
            val request = androidx.work.OneTimeWorkRequestBuilder<DailyAggregateWorker>().build()
            WorkManager.getInstance(context).enqueue(request)
        }

        /**
         * 立即采集并**等它写完**再返回。
         *
         * [runNow] 只是入队，Worker 何时被调度、写库何时完成都不确定，
         * 调用方紧接着读库必然拿到上一次的旧值——界面表现为「点一次没反应、
         * 点第二次才有数据」。手动采集这类需要立刻出数的场景必须走这里。
         */
        suspend fun collectNow(context: Context): Boolean = withContext(Dispatchers.IO) {
            runCatching {
                val request = androidx.work.OneTimeWorkRequestBuilder<DailyAggregateWorker>().build()
                val wm = WorkManager.getInstance(context)
                wm.enqueue(request)
                // 等到 Worker 进入终态：写库发生在 doWork 内，终态才代表数据已落库
                wm.getWorkInfoByIdFlow(request.id)
                    .filterNotNull()
                    .first { it.state.isFinished }
                    .state == WorkInfo.State.SUCCEEDED
            }.getOrDefault(false)
        }
    }
}
