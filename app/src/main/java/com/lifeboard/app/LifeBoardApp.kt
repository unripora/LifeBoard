package com.lifeboard.app

import android.app.Application
import android.content.Context
import com.lifeboard.app.platform.AppForegroundGate
import com.lifeboard.app.platform.AppProcess
import com.lifeboard.app.rust.RustAndroidContext
import com.lifeboard.app.rust.RustCoreRuntime
import com.lifeboard.server.collect.DailyAggregateWorker
import com.lifeboard.server.log.AndroidAppLogger
import com.lifeboard.server.platform.AndroidPlatformDependencies
import com.lifeboard.server.platform.AndroidSettingsStore
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.server.mihealth.MiHealthMigration
import com.lifeboard.server.plugin.PluginManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * 应用级初始化入口。
 *
 * 为什么必须有这一层：插件扫描原先放在 `MainActivity.onCreate()` 里，
 * 但 WorkManager 会在**没有 Activity** 的情况下为后台任务单独拉起进程。
 * 那种进程里插件注册表是空的，定时聚合会跑成「一个插件都没有」，
 * 表现为后台明明在执行、数据却一直不更新。
 *
 * 所以插件的注册与调度都收敛到这里：进程一起来先注册插件，再注册周期任务。
 * 放在后台协程里做，解压插件包与启动 JS 运行时都是 IO，不能卡启动；
 * 失败也不影响应用启动，插件是可选能力。
 */
class LifeBoardApp : Application() {

    override fun onCreate() {
        super.onCreate()
        // 每个进程（含后台任务拉起的进程）都要先交接 Android 上下文给 Rust 核心，
        // 否则 Rust 侧 TLS 证书校验不可用（DoH/ECH 全部失败）。
        RustAndroidContext.ensure(this)
        // 后续的沉浸页等辅助进程不重复启动核心、扫描、迁移与调度
        if (!AppProcess.isMainProcess(Application.getProcessName(), packageName)) return

        // 日志通道必须最先起来：后面的初始化即使失败，原因也得留在库里，
        // 否则用户遇到的只有「打不开」，没有任何可查的线索
        AndroidAppLogger.init(this)
        AppLogger.info("应用启动，版本 ${versionText()}")

        // Phase 4：本地恢复若已暂存，必须在任何数据库连接打开前替换数据库
        com.lifeboard.server.storage.BackupRestore.applyPending(this)

        // 全局 JS 定时器只能在整个应用退到后台时暂停（见 AppForegroundGate）
        registerActivityLifecycleCallbacks(AppForegroundGate)

        // Phase 2：在创建任何平台依赖之前同步完成旧设置/插件包迁移，再把默认
        // SettingsStore 切到 SQLite；迁移失败则保持旧 SharedPreferences，不进入半迁移状态。
        runCatching {
            val report = com.lifeboard.server.storage.LegacyStorageMigrator
                .migrate(this@LifeBoardApp)
            AndroidSettingsStore.databaseBacked = true
            if (!report.alreadyDone) {
                AppLogger.info(
                    "旧存储迁移完成：settings=${report.settings} packages=${report.packages} " +
                        "trusted=${report.trustedPackages} skipped=${report.skippedPackages}",
                )
            }
            runCatching {
                val maintenance = com.lifeboard.shared.repository.sqldelight.SqldelightPluginPackageStore(
                    com.lifeboard.server.db.DatabaseProviders.database(this@LifeBoardApp),
                ).reconcileAndGc(filesDir)
                if (maintenance.broken > 0 || maintenance.pendingCleared > 0 ||
                    maintenance.versionsPruned > 0 || maintenance.blobsRemoved > 0
                ) {
                    AppLogger.info(
                        "插件包对账：broken=${maintenance.broken} pendingCleared=${maintenance.pendingCleared} " +
                            "pruned=${maintenance.versionsPruned} blobsRemoved=${maintenance.blobsRemoved}",
                    )
                }
            }.onFailure { AppLogger.error("插件包启动对账失败", it) }
        }.onFailure {
            AndroidSettingsStore.databaseBacked = false
            AppLogger.error("旧存储迁移失败，继续使用旧设置存储", it)
        }

        // Rust 核心（Phase 8.6）：由进程级入口拉起，唯一业务实现。
        // WorkManager 会在没有 Activity 的情况下单独拉起进程，若只在 Activity 启动核心，
        // 后台任务与界面就会各用一套数据入口；放这里保证同一进程只有一个核心。
        //
        // 不再提供 `ui_core=kotlin` 回退：核心加载失败就直接让桥调用报错，
        // 原因留在日志里，用户修好环境再启动。保留第二套 Kotlin 业务实现只会
        // 让同一功能有两种行为，长期维护成本远高于一次明确的启动失败。
        appScope.launch {
            val deps = AndroidPlatformDependencies.forProcess(this@LifeBoardApp)
            runCatching {
                RustCoreRuntime.ensureStarted(this@LifeBoardApp, deps)
            }.onSuccess { started ->
                if (started) {
                    // Phase 4：每日自动备份（当天已有则跳过）
                    runCatching {
                        val settings = AndroidSettingsStore(this@LifeBoardApp)
                        val params = org.json.JSONObject()
                            .put("dataRoot", filesDir.absolutePath)
                            .put(
                                "deviceId",
                                com.lifeboard.app.sync.AndroidSyncConfig.deviceId(settings),
                            )
                            .toString()
                        RustCoreRuntime.call("backup.daily", params)
                    }.onFailure { AppLogger.warn("每日自动备份触发失败：${it.message.orEmpty()}") }
                }
            }.onFailure { AppLogger.error("启动 Rust 核心失败", it) }
        }

        // SupervisorJob：一个初始化失败不该把其余的也一起取消
        appScope.launch {
            runCatching { PluginManager.refresh(this@LifeBoardApp) }
                .onFailure { AppLogger.error("启动时扫描插件失败", it) }

            // 小米健康从内置源改成插件后，内置实现产出的历史行已无生产者。
            // 不清掉的话面板会留一张永远不更新的卡片；标记过就不再重复执行
            runCatching { MiHealthMigration.cleanupLegacyRows(this@LifeBoardApp) }
                .onFailure { AppLogger.warn("清理小米历史数据失败：${it.message.orEmpty()}") }
        }

        // 调度不依赖插件扫描结果：采集时还会再查一次注册表，
        // 而且周期任务注册本身很快，没必要等 IO 扫描完
        runCatching { DailyAggregateWorker.schedule(this) }
            .onFailure { AppLogger.error("注册自动刷新失败", it) }
    }

    companion object {

        /**
         * 版本号文本，形如 `0.2.0(2)`。
         *
         * 走 PackageManager 而不是 `BuildConfig`：后者在本模块没有开启生成，
         * 为了一个日志字段去改构建开关不值得。
         */
        private fun Context.versionText(): String = runCatching {
            val info = packageManager.getPackageInfo(packageName, 0)
            val code = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
                info.longVersionCode
            } else {
                @Suppress("DEPRECATION")
                info.versionCode.toLong()
            }
            "${info.versionName}($code)"
        }.getOrDefault("未知")

        /**
         * 应用级协程作用域。
         *
         * 用 [Dispatchers.Default] 而不是 IO：插件注册会解压包、启动 JS 运行时并
         * 解析 manifest，属于 CPU 与 IO 的混合负载，Default 的线程池语义更贴切。
         * 它是进程级单例，与 Application 同生命周期，不需要取消。
         */
        private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    }
}
