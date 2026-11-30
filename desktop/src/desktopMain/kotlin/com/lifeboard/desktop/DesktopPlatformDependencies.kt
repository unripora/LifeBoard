package com.lifeboard.desktop

import app.cash.sqldelight.db.SqlDriver
import com.lifeboard.core.util.Dates
import com.lifeboard.desktop.apps.DesktopAppCatalog
import com.lifeboard.desktop.backend.DesktopCollectionBackend
import com.lifeboard.desktop.backend.DesktopRemindBackend
import com.lifeboard.desktop.backend.DesktopRulesBackend
import com.lifeboard.desktop.log.DesktopAppLogger
import com.lifeboard.desktop.platform.AwtDesktopShell
import com.lifeboard.desktop.platform.DesktopAppIconProvider
import com.lifeboard.desktop.platform.DesktopAppInfo
import com.lifeboard.desktop.platform.DesktopCredentialStore
import com.lifeboard.desktop.platform.DesktopDashboardBackend
import com.lifeboard.desktop.platform.DesktopRawRecordSink
import com.lifeboard.desktop.platform.DesktopShellCapabilities
import com.lifeboard.desktop.platform.DesktopSourceHealthProbe
import com.lifeboard.desktop.platform.PrefsSettingsStore
import com.lifeboard.desktop.plugin.DesktopPluginCollector
import com.lifeboard.desktop.plugin.DesktopPluginDetailStore
import com.lifeboard.desktop.plugin.DesktopPluginHost
import com.lifeboard.desktop.plugin.DesktopPluginInvoker
import com.lifeboard.desktop.plugin.DesktopPluginRepository
import com.lifeboard.desktop.schedule.DesktopScheduler
import com.lifeboard.desktop.screentime.DesktopScreenTimeBackend
import com.lifeboard.desktop.screentime.NativeFrontWindowProbe
import com.lifeboard.desktop.screentime.UnavailableFrontWindowProbe
import com.lifeboard.desktop.secret.DpapiSecretCodec
import com.lifeboard.shared.db.DatabaseDriverFactory
import com.lifeboard.shared.db.DatabaseStores
import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.panel.ConditionEvaluator
import com.lifeboard.shared.panel.DatabasePanelScope
import com.lifeboard.shared.panel.PluginMetric
import com.lifeboard.shared.panel.PluginMetricSet
import com.lifeboard.shared.platform.CaptureBackend
import com.lifeboard.shared.platform.PlatformDependencies
import com.lifeboard.shared.platform.SecretCodec
import com.lifeboard.shared.platform.SettingsStore
import com.lifeboard.shared.platform.UiShellPreference
import com.lifeboard.shared.plugin.host.HostPluginContext
import com.lifeboard.shared.repository.CredentialVault
import com.lifeboard.shared.ui.plugin.widget.SharedPluginWidgetsBackend
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * 桌面端依赖装配。
 *
 * ## 双装配（Phase 1.1）
 *
 * 迁移期旧 JCEF/Compose 壳与新 Tauri 核心并存。二者共用同一份业务后端，
 * 差别只在「通知 / 文件选择 / 文本导出」三项必须由壳实现的能力：
 *
 * - 旧壳默认使用 [AwtDesktopShell]（AWT 托盘气泡 + Swing 对话框），行为不变；
 * - 新核心在启动最早处调用 [installShell] 注入 `ShellRpcCapabilities`，
 *   把调用转成对 Rust 壳的 `host_request`。
 *
 * 进程内只允许安装一次；安装后固定，避免两套壳抢同一份单例。
 */
object DesktopPlatformDependencies {

    /**
     * 库文件位置。
     *
     * 放用户主目录下的 `.lifeboard/lifeboard.db`，不写进安装目录——
     * 那个目录在 Program Files 下通常不可写，且升级时会整个被替换掉。
     */
    private val dbFile: File
        get() = File(System.getProperty("user.home"), ".lifeboard/lifeboard.db")

    // ───────── 壳能力注入 ─────────

    @Volatile
    private var installedShell: DesktopShellCapabilities? = null

    @Volatile
    private var shellResolved = false

    /**
     * 安装新壳的能力实现。
     *
     * 必须在任何业务单例被创建之前调用（`CoreMain` 的第一步）。
     * 失败是编程错误而非运行时状况，直接抛。
     */
    fun installShell(shell: DesktopShellCapabilities) {
        synchronized(this) {
            check(installedShell == null && !shellResolved) {
                "桌面壳能力只能安装一次，且必须在业务装配之前"
            }
            installedShell = shell
        }
    }

    /** 当前生效的壳能力；未注入时回落到旧壳的 AWT 实现 */
    val shell: DesktopShellCapabilities by lazy {
        shellResolved = true
        installedShell ?: AwtDesktopShell
    }

    // ───────── 数据层 ─────────

    /**
     * 数据库驱动，进程内单例。
     *
     * 必须单例：`JdbcSqliteDriver` 内部维护连接池，每次新建会让多个连接
     * 各自对同一个库跑迁移，第二条会因「表已存在」直接失败。
     * 保留引用是为了退出时能显式 close（Phase 2.6）。
     */
    @Volatile
    private var dbDriverInit: SqlDriver? = null

    private val dbDriver: SqlDriver by lazy {
        dbFile.parentFile?.mkdirs()
        DatabaseDriverFactory().create(dbFile.absolutePath).also { dbDriverInit = it }
    }

    private val stores: DatabaseStores by lazy { DatabaseStores(LifeBoardDb(dbDriver)) }

    /**
     * 应用主 scope。
     *
     * 所有「同步回调 → 异步工作」的转换都挂在它上面。
     * 与界面 scope 分开：界面重组不该影响提醒的投递。
     */
    private val appScope: CoroutineScope by lazy {
        CoroutineScope(SupervisorJob() + Dispatchers.Default)
    }

    private val settings: SettingsStore by lazy { PrefsSettingsStore() }

    /** 进程内定时器。退出时要 `shutdown()`，否则挂起的协程会拖住 JVM */
    private val schedulerInternal: DesktopScheduler by lazy { DesktopScheduler() }

    private val notifierInternal: com.lifeboard.shared.platform.Notifier
        get() = shell.notifier

    /**
     * 提醒后端，进程内单例。
     *
     * 必须单例而不是在 `create()` 里新建：它持有定时器的 tag → 回调注册表。
     * 若每次 `create()` 都造一个新的，`bootstrap()` 重排时注册的回调
     * 与界面拿到的那个实例就不是同一批对象——表现是「提醒到点了但什么都没发生」。
     */
    private val remindBackendInternal: DesktopRemindBackend by lazy {
        DesktopRemindBackend(stores, schedulerInternal, notifierInternal, appScope)
    }

    /** 采集/刷新后端，同样必须单例（理由同上） */
    private val collectionBackendInternal: DesktopCollectionBackend by lazy {
        DesktopCollectionBackend(stores, schedulerInternal, settings, appScope)
    }

    /**
     * 屏幕时长后端。
     *
     * 必须单例：它持有「上次采样是哪个应用、几点」这份内存状态。
     * 多实例会让每份各记一半，最终写库时互相覆盖。
     */
    private val screenTimeBackendInternal: DesktopScreenTimeBackend by lazy {
        DesktopScreenTimeBackend(
            metricStore = stores.metricStore,
            frontWindow = if (isWindows()) {
                NativeFrontWindowProbe()
            } else {
                UnavailableFrontWindowProbe
            },
        )
    }

    /**
     * 凭据加解密。
     *
     * Windows 上用 DPAPI；其它平台没有 Crypt32，构造时会抛
     * `UnsatisfiedLinkError`，所以按平台选择。非 Windows 落到
     * [SecretCodec.Insecure] 并明确打印，而不是直接崩。
     */
    private val secretCodec: SecretCodec by lazy {
        if (isWindows()) {
            DpapiSecretCodec()
        } else {
            System.err.println(
                "[LifeBoard] 非 Windows 平台：插件凭据将以明文保存（无 DPAPI 可用）。",
            )
            SecretCodec.Insecure
        }
    }

    /**
     * 插件仓库。
     *
     * 必须单例：它缓存了一次全量扫描的结果，也持有全部运行中的 QuickJS 运行时。
     */
    @Volatile
    private var pluginRepositoryInit: DesktopPluginRepository? = null

    private val pluginRepository: DesktopPluginRepository by lazy {
        DesktopPluginRepository(
            settings = settings,
            credentials = credentials,
            pluginStore = stores.pluginStore,
            metricStore = stores.metricStore,
            notifierProvider = { notifierInternal },
        ).also { pluginRepositoryInit = it }
    }

    /** 插件采集器：与插件调用共用同一个 rawRecordSink，保证归约规则一致 */
    private val pluginCollector: DesktopPluginCollector by lazy {
        DesktopPluginCollector(
            repository = pluginRepository,
            metricStore = stores.metricStore,
            credentialStoreFactory = { id -> credentialsStore(id) },
            rawRecordSink = pluginRawRecordSink,
        )
    }

    /** 裸记录落库的共用通道 */
    private val pluginRawRecordSink: DesktopRawRecordSink by lazy {
        DesktopRawRecordSink(stores) { pluginRepository }
    }

    /**
     * 插件业务调用。
     *
     * `collectRunner` 接插件采集器而非 [DesktopCollectionBackend]：
     * 后者只判定任务达成，不拉插件数据。
     */
    private val pluginInvokerInternal: com.lifeboard.shared.platform.PluginInvoker by lazy {
        DesktopPluginInvoker(
            repository = pluginRepository,
            metricStore = stores.metricStore,
            collectRunner = { pluginId -> collectPlugin(pluginId) },
            hostContextFactory = { pluginId ->
                HostPluginContext(
                    pluginId = pluginId,
                    filesDirPathProvider = { pluginDataDir(pluginId).absolutePath },
                    credentialStoreFactory = { id -> credentialsStore(id) },
                    metricStore = stores.metricStore,
                    rawRecordSink = pluginRawRecordSink,
                )
            },
        )
    }

    /**
     * 读界面壳偏好（M10）。默认 Web；Compose 作为回滚路径保留一个版本。
     */
    fun readShellPreference(): String = UiShellPreference.read(settings)

    /** 写界面壳偏好；下次启动生效，不做运行时热切 */
    fun writeShellPreference(value: String) {
        UiShellPreference.write(settings, value)
    }

    fun create(): PlatformDependencies {
        // 插件宿主只建一个：卡片后端与列表页必须看到同一份「装了什么/信不信」
        val pluginHost = DesktopPluginHost(pluginRepository)
        val capabilities = this.shell
        return PlatformDependencies(
        settings = settings,
        appInfo = DesktopAppInfo(),
        filePicker = capabilities.filePicker,
        notifier = capabilities.notifier,
        scheduler = schedulerInternal,
        remind = remindBackendInternal,
        rules = DesktopRulesBackend(stores, remindBackendInternal),
        dashboard = DesktopDashboardBackend(stores.dashboardStore),
        screenTime = screenTimeBackendInternal,
        sourceHealth = DesktopSourceHealthProbe,
        plugins = pluginHost,
        pluginInvoker = pluginInvokerInternal,
        pluginDetailStore = DesktopPluginDetailStore(stores.pluginStore) { pluginRepository },
        // 面板数据走真实数据库；额外覆盖 pluginMetrics 列出已信任插件的指标
        panelScope = object : DatabasePanelScope(stores) {
            override suspend fun pluginMetrics(): Map<String, PluginMetricSet> =
                withContext(Dispatchers.IO) {
                    pluginRepository.plugins()
                        .filter { it.trusted }
                        .associate { entry ->
                            entry.pluginId to PluginMetricSet(
                                displayName = entry.displayName,
                                metrics = entry.metrics.mapValues { (_, spec) ->
                                    PluginMetric(
                                        displayName = spec.displayName,
                                        bucket = spec.bucket,
                                        unit = spec.unit,
                                    )
                                },
                            )
                        }
                }

            /** 任务保存后重排提醒：单条重排会在跨任务的时间冲突上算错 */
            override suspend fun onTaskSaved(taskId: Long) {
                remindBackendInternal.rescheduleAll()
            }

            /** 任务删除后撤销它已登记的定时器（不撤回已弹出的托盘通知） */
            override suspend fun onTaskDeleted(taskId: Long) {
                remindBackendInternal.cancelTask(taskId)
            }
        },
        // 布局存储与面板数据同源，必须取同一个 stores 实例
        dashboardStore = stores.dashboardStore,
        collection = collectionBackendInternal,
        capture = CaptureBackend.Unavailable,
        appIcon = DesktopAppIconProvider,
        textExporter = capabilities.textExporter,
        logStore = stores.logStore,
        appCatalog = DesktopAppCatalog(),
        ruleStore = stores.ruleStore,
        pluginWidgets = SharedPluginWidgetsBackend(pluginInvokerInternal, pluginHost),
        )
    }

    /**
     * 应用启动时的初始化。
     *
     * 必须在界面/页面可用之前调。要做两件事：
     * 1. **重新登记定时器**——进程内的定时器上次退出时全丢了；
     * 2. 把已保存的自动刷新周期接上，并起屏幕时长采样。
     */
    suspend fun bootstrap() {
        // 日志通道最先起来：后面的初始化即使失败，原因也得留下
        DesktopAppLogger.init { runCatching { stores.logStore }.getOrNull() }
        remindBackendInternal.rescheduleAll()
        collectionBackendInternal.restoreOnStartup()
        startScreenTimeSampling()
    }

    /**
     * 起一个后台循环，定期采样前台窗口（30 秒）。
     *
     * 屏幕时长的数据是攒出来的：只有一直有人在采样，「今天用了多久」才有意义。
     */
    private fun startScreenTimeSampling() {
        appScope.launch {
            while (isActive) {
                delay(SCREEN_TIME_SAMPLE_INTERVAL_MILLIS)
                runCatching { screenTimeBackendInternal.tick() }
            }
        }
    }

    /**
     * 退出清理（Phase 2.6）。
     *
     * 停定时器、取消协程、释放 QuickJS 运行时、关闭数据库连接。
     * 只对**已经初始化**的插件仓库与驱动做释放，避免退出时反而把它们创建出来。
     */
    fun shutdown() {
        runCatching { schedulerInternal.shutdown() }
        runCatching { appScope.cancel() }
        runCatching { pluginRepositoryInit?.closeAll() }
        runCatching { dbDriverInit?.close() }
    }

    /** 凭据保管实例。放在装配层而不是让调用方各 new 一个 */
    val credentials: CredentialVault by lazy {
        CredentialVault(stores.pluginStore, secretCodec)
    }

    /**
     * 插件私有数据目录（`~/.lifeboard/plugins/<id>/`）。
     *
     * pluginId 最终会拼进路径，早一步拦住 "../" 之类的越权。
     */
    private fun pluginDataDir(pluginId: String): File {
        require(HostPluginContext.isSafePluginId(pluginId)) { "非法 pluginId：$pluginId" }
        return File(System.getProperty("user.home"), ".lifeboard/plugins/$pluginId")
            .apply { mkdirs() }
    }

    /** 某插件的凭据存储。共享的 CredentialVault 按 pluginId 分槽 */
    private fun credentialsStore(pluginId: String): com.lifeboard.plugin.api.CredentialStore =
        DesktopCredentialStore(pluginId, credentials)

    /** 只采一个插件（详情页「立即同步」），随后重判当日任务 */
    private suspend fun collectPlugin(pluginId: String): Boolean =
        finishCollection(pluginCollector.collectOne(pluginId))

    /**
     * 采集后重判任务。
     *
     * 数据进了库，若不重判任务，用户的打卡状态不会更新，界面上看起来「同步了但没变化」。
     * 判定失败不影响采集结论：数据已落库是事实，判定下次刷新还会再算。
     */
    private suspend fun finishCollection(collected: Boolean): Boolean {
        runCatching {
            ConditionEvaluator(stores.taskStore, stores.metricStore)
                .evaluateAll(Dates.todayString(), persist = true)
        }
        return collected
    }

    private fun isWindows(): Boolean =
        System.getProperty("os.name").orEmpty().startsWith("Windows", ignoreCase = true)

    /** 统一的「这个能力在桌面端还没做」异常 */
    internal fun notImplemented(capability: String): Nothing =
        throw UnsupportedOperationException("桌面端尚未实现：$capability（计划在后续里程碑补齐）")
}

/**
 * 前台窗口采样间隔（30 秒）。
 *
 * 密了浪费 CPU，稀了会把短暂切换整段算给错的应用。
 */
private const val SCREEN_TIME_SAMPLE_INTERVAL_MILLIS = 30_000L
