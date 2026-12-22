package com.lifeboard.server.plugin

import android.content.Context
import android.net.Uri
import com.lifeboard.plugin.api.ActionResult
import com.lifeboard.plugin.api.AuthState
import com.lifeboard.plugin.api.HeaderCard
import com.lifeboard.plugin.api.LoginOptions
import com.lifeboard.plugin.api.LoginResult
import com.lifeboard.plugin.api.SessionAction
import com.lifeboard.plugin.api.SessionConfig
import com.lifeboard.plugin.api.SessionEvent
import com.lifeboard.plugin.api.SessionUiEvent
import com.lifeboard.plugin.api.PluginNode
import com.lifeboard.server.collect.DailyAggregateWorker
import com.lifeboard.server.db.DatabaseProviders
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.platform.PendingPlugin
import com.lifeboard.shared.platform.PluginList
import com.lifeboard.shared.platform.PluginSummary
import com.lifeboard.shared.platform.StreamingSourcePlugin
import com.lifeboard.shared.plugin.fs.AndroidPluginFileSystem
import com.lifeboard.shared.plugin.js.PluginDirWatcher
import com.lifeboard.shared.repository.PluginDataPurger
import com.lifeboard.shared.repository.model.PluginInstanceRecord
import com.lifeboard.server.plugin.js.JsPluginInstallService
import com.lifeboard.server.collect.PluginScheduleWorker
import com.lifeboard.server.plugin.js.JsPluginLoader
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * 插件系统的对外入口：扫描、信任与撤销。
 *
 * UI 只跟这个类打交道，不直接碰 [JsPluginLoader] 和 [JsPluginInstallService]。
 *
 * ## 为什么这里几乎全是转发
 *
 * 「加载插件」和「把插件注册进调度」必须同时发生，否则插件在列表里看得见却永远不采数。
 * 这个约束的落实放在 [JsPluginLoader.scan] 内部（在同一个临界区里完成二者），
 * 因此本类不再承担编排职责，只负责：
 * - 把 `Context` 收敛成 `applicationContext`，避免调用方传入 Activity 造成泄漏
 * - 把「信任后立即生效」「撤销后停止调度」这两个用户动作翻译成存储 + 扫描
 *
 * 如果将来出现新的跨步骤编排需求（如安装 → 校验 → 注册），仍应加在这里。
 *
 * ## 只剩一条轨道
 *
 * APK 轨（`.apk` + `DexClassLoader`）已于 M6b 移除，现在只有 JS 轨。
 * 移除的理由不是「APK 不好用」，而是两条轨意味着两套加载器、两套安装校验、两套信任语义，
 * 而它们服务的插件数量是 1——小米健康 JS 版覆盖了 APK 版的同一 pluginId 与全部 15 个指标。
 */
object PluginManager {

    /**
     * 扫描/安装/信任的串行锁。
     *
     * 这几条路径都会重建插件注册表：`refresh` 内部先 `closeAll()` 再重新加载。
     * 两处并发进入时，后进入者会把前者刚加载好的运行时关掉，
     * 后者随即又建一套，最终注册表里指向的是被关闭的实例——表现为
     * 「插件列表里有，点进去全空」或「采集偶发拿不到数据」。
     */
    private val lifecycleLock = Any()

    /**
     * 插件盘面的推送通道。
     *
     * 初值 `ready = false`：订阅者立刻拿到「加载中」，界面显示进度而不是
     * 「一个插件都没有」——后者会诱导用户去重装一个没问题的插件。
     */
    private val state = MutableStateFlow(PluginList())

    /** 监听器所在的 scope。用应用级而非界面级：插件变化与某个页面开没开无关 */
    private val watcherScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    private var watcher: PluginDirWatcher? = null

    /**
     * 插件盘面的持续观察。
     *
     * 首次调用时装上目录监听并异步做一次全量扫描。之后用户用文件管理器
     * 把包拷进插件目录、覆盖成新版本、删掉包，都会自动重扫并推给界面。
     *
     * 这里不用 `ContentObserver`：插件目录在应用私有区，外部只能通过
     * 我们自己的安装入口写入——但用户仍可能用 adb、备份恢复、或未来的
     * 「从文件夹导入」把包放进去。轮询判断与桌面端共用同一套规则，
     * 两端不会各自演化出不同的「什么时候算变化」。
     */
    fun snapshots(context: Context): StateFlow<PluginList> {
        val appContext = context.applicationContext
        ensureWatcher(appContext)
        return state.asStateFlow()
    }

    private fun ensureWatcher(appContext: Context) {
        if (watcher != null) return
        synchronized(lifecycleLock) {
            if (watcher != null) return
            watcher = PluginDirWatcher(
                fileSystem = AndroidPluginFileSystem(appContext.filesDir),
                suffix = JsPluginLoader.SUFFIX,
                scope = watcherScope,
                onChange = {
                    // 失败不往上抛：目录可能正被写入，下一次轮询会再来一遍。
                    // 抛出去会让监听协程退出，用户之后改目录就永远没反应了
                    runCatching { refresh(appContext) }
                        .onFailure { AppLogger.error("插件目录变化后重扫失败", it) }
                },
            ).also { it.start() }
        }
    }

    /**
     * 首次扫描是否已完成。
     *
     * 列表查询只读缓存，但冷启动时启动协程可能还没扫完；
     * 未扫过就返回空列表会让界面误以为「一个插件都没有」。
     */
    @Volatile
    private var scanned = false

    /**
     * 重新扫描并同步注册表。
     *
     * 触发点：应用启动、用户安装新插件、用户撤销信任、插件目录变化。
     *
     * 串行化执行：见 [lifecycleLock]。
     */
    fun refresh(context: Context): List<LoadedPlugin> {
        val appContext = context.applicationContext
        val loaded = synchronized(lifecycleLock) {
            JsPluginLoader.scan(appContext)
        }
        scanned = true
        publish(appContext, loaded)
        // 插件声明的后台采集周期（manifest `schedule`）：扫描后同步注册/取消。
        // 失败只记日志：定时采集是可选能力，不能把插件列表整个拖垮。
        runCatching { PluginScheduleWorker.sync(appContext, loaded) }
            .onFailure { AppLogger.warn("注册插件定时采集失败：${it.message.orEmpty()}") }
        return loaded
    }

    /**
     * 列表查询用的已加载快照。
     *
     * 已扫描过直接读内存里的 `loaded`，不重复调用 [JsPluginLoader.scan]；
     * 尚未扫描（冷启动竞态）时才补一次扫描并等待结果。
     */
    fun loadedOrScan(context: Context): List<LoadedPlugin> {
        if (!scanned) return refresh(context)
        return loaded(context)
    }

    /**
     * 把一次扫描的结果推给订阅者。
     *
     * 在锁**外面**做：`CredentialVault.slots` 要查库，占着 lifecycleLock
     * 会让并发的安装/信任动作排在一次数据库读后面，而这段时间里它们本可以
     * 什么都不用等。
     */
    private fun publish(appContext: Context, loaded: List<LoadedPlugin>) {
        // 凭据槽位要查库，是挂起调用；放进 scope 里算，算完再推。
        // 不在这里 await 的原因：refresh() 的调用方遍布安装、信任、后台采集，
        // 为了一个「列表上要不要显示登录按钮」的字段把它们全改成挂起得不偿失
        watcherScope.launch {
            state.value = PluginList(
                installed = loaded.map {
                    PluginSummary(
                        pluginId = it.pluginId,
                        displayName = it.plugin.displayName,
                        packageName = it.archive.packageName,
                        versionName = it.archive.versionName,
                        archiveName = it.archiveName,
                        metricCount = it.metrics.size,
                        trusted = it.trusted,
                        signatureHashes = it.archive.signatureHashes.toList(),
                        // 与桌面端同一判据：插件**声明**了凭据槽位就说明它有账号体系。
                        // 不能拿「库里有没有存过凭据」来判断：刚装好、还没登录过时
                        // 槽位是空的，界面会把「登录」入口整个藏掉（安卓曾因此没有登录按钮）
                        needsLogin = it.plugin.credentialSpec.slots.isNotEmpty(),
                        datasets = it.archive.datasets,
                        consumes = it.archive.consumes,
                        actions = it.archive.actions,
                        logo = pluginLogoDataUri(appContext, it),
                        surfaceAvailable = it.archive.supportsSurface,
                    )
                },
                pending = pending(appContext).map {
                    PendingPlugin(
                        archiveName = it.archiveName,
                        packageName = it.packageName,
                        versionName = it.versionName,
                        unsigned = it.unsigned,
                        reason = it.reason,
                        signatureHashes = it.identity?.signatureHashes?.toList().orEmpty(),
                    )
                },
                broken = broken(appContext).map {
                    PendingPlugin(
                        archiveName = it.archiveName,
                        packageName = it.packageName,
                        versionName = "",
                        unsigned = false,
                        reason = it.reason,
                        signatureHashes = emptyList(),
                    )
                },
                ready = true,
            )
        }
    }

    /**
     * 信任一个待信任插件，并立即生效。
     *
     * 用户的意图是「现在就能用」，所以这里连带重新扫描，而不是等下次启动。
     */
    fun trust(context: Context, identity: PluginIdentity) {
        val appContext = context.applicationContext
        synchronized(lifecycleLock) {
            PluginTrustStore.trust(appContext, identity)
            com.lifeboard.server.storage.PluginPackageRecords.trustIdentity(
                appContext,
                identity.packageName,
                identity.signatureHashes,
            )
        }
        refresh(appContext)
    }

    /**
     * 撤销信任。
     *
     * 只标记该插件不可调度，**不重建整个列表**：重建会连带换掉其他正在采集的插件实例。
     * 撤销的目的就是「别再用了」，让正在跑的那次自然结束即可。
     *
     * 标记会同时从 `SourceProviderRegistry` 撤掉该插件的 Provider（见
     * `JsPluginLoader.registerProviders` 按 `trusted` 过滤），因此界面里
     * 不会再有它的数据源入口；已经取走的采集器会通过同一个包装上的
     * `trusted = false` 观察到停止标记。
     */
    fun revokeTrust(context: Context, pluginId: String) {
        val appContext = context.applicationContext
        val archive = JsPluginLoader.find(appContext, pluginId)?.archive ?: return
        PluginTrustStore.revokePackage(appContext, archive.packageName)
        com.lifeboard.server.storage.PluginPackageRecords.revokeTrust(appContext, pluginId)
        JsPluginLoader.markUntrusted(appContext, pluginId)
        // 注册表里该插件的 Provider 仍在，但 isSchedulable 会返回 false，
        // PluginDataSource 也会因 trusted=false 返回空数据与「已撤销」状态
    }

    /** 当前已加载的插件 */
    fun loaded(context: Context): List<LoadedPlugin> =
        JsPluginLoader.loadedPlugins(context.applicationContext)

    /** 加载失败的插件及原因，供 UI 展示 */
    fun broken(context: Context): List<BrokenPluginEntry> =
        JsPluginLoader.brokenPlugins(context.applicationContext).map {
            // 包的包名读不出来时用文件名兜底，否则列表里会出现空白项
            BrokenPluginEntry(
                archiveName = it.archiveName,
                packageName = it.archiveName.substringBeforeLast('.'),
                reason = it.reason,
            )
        }

    /** 已安装但尚未信任/无签名的插件，供 UI 展示信任入口 */
    fun pending(context: Context): List<PendingPluginEntry> =
        JsPluginLoader.pendingPlugins(context.applicationContext).map {
            PendingPluginEntry(
                archiveName = it.archiveName,
                packageName = it.packageName,
                versionName = it.versionName,
                identity = it.identity,
                unsigned = it.unsigned,
                reason = it.reason,
            )
        }

    /**
     * 卸载插件：删包 + 清除安装记录 + 撤销信任 + 重新扫描。
     *
     * @param clearData true 时一并清掉该插件产生的全部数据（私有目录、凭据、
     *   历史采集）。false 时保留——用户可能只是想换版本重装，账号和缓存
     *   没了就得重新登录、历史曲线也断了。
     */
    suspend fun uninstall(context: Context, pluginId: String, clearData: Boolean) {
        val appContext = context.applicationContext
        val metricKeys = synchronized(lifecycleLock) {
            val js = JsPluginLoader.find(appContext, pluginId) ?: return
            val keys = js.plugin.metrics.map { it.metricKey }
            JsPluginLoader.closeAll(appContext)
            JsPluginLoader.remove(appContext, js.archiveName)
            PluginTrustStore.revokePackage(appContext, js.archive.packageName)
            com.lifeboard.server.storage.PluginPackageRecords.deletePlugin(appContext, pluginId)
            keys
        }
        if (clearData) {
            clearPluginData(appContext, pluginId, metricKeys)
        }
        refresh(appContext)
    }

    /**
     * 清空某插件产生的全部数据，但保留插件包与信任关系。
     *
     * 与「清除凭据」不同：那个只让插件回到未登录，这里连历史采集一起删。
     * 编排在共享层的 [PluginDataPurger]，平台差异只有「私有目录在哪」。
     */
    suspend fun clearPluginData(context: Context, pluginId: String) {
        val appContext = context.applicationContext
        val keys = JsPluginLoader.find(appContext, pluginId)?.plugin?.metrics?.map { it.metricKey }.orEmpty()
        clearPluginData(appContext, pluginId, keys)
    }

    private suspend fun clearPluginData(
        appContext: Context,
        pluginId: String,
        metricKeys: Collection<String>,
    ) {
        PluginDataPurger(
            pluginStore = DatabaseProviders.pluginStore(appContext),
            metricStore = DatabaseProviders.metricStore(appContext),
            clearCredentials = { id -> CredentialVault.clearPlugin(appContext, id) },
            deleteDataDir = {
                // 删整个插件目录而不只是 data 子目录：目录里若将来还有别的东西
                // （缓存、导出文件），「清除数据」都不该留下
                File(File(appContext.filesDir, "plugins"), it).deleteRecursively()
                File(File(appContext.filesDir, "plugin-data"), it).deleteRecursively()
            },
            datasetStore = DatabaseProviders.datasetStore(appContext),
            datasetGrantStore = DatabaseProviders.datasetGrantStore(appContext),
        ).purge(pluginId, metricKeys)
    }

    /**
     * 卸载一个尚未信任的包。
     *
     * 它没被加载过，拿不到 [LoadedPlugin]，只能靠文件名删。
     */
    fun uninstallPending(context: Context, archiveName: String) {
        val appContext = context.applicationContext
        com.lifeboard.server.storage.PluginPackageRecords.deletePendingArchive(appContext, archiveName)
        synchronized(lifecycleLock) {
            JsPluginLoader.closeAll(appContext)
            JsPluginLoader.remove(appContext, archiveName)
        }
        refresh(appContext)
    }

    // ---- 登录 ----

    /**
     * 向插件发起一轮登录。
     *
     * 登录**流程**完全在插件里，宿主只做三件事：给它一个绑定了 pluginId 的上下文、
     * 把用户填的值传进去、把结果原样交回 UI。
     *
     * 之所以要这个入口而不是让 UI 直接调插件：
     * [HostPluginContext] 的构造需要收敛 `applicationContext`，且插件实例只能从
     * [JsPluginLoader] 拿到手。UI 不应该知道这两件事。
     *
     * @param inputs 上一轮 [LoginResult.NeedInput] 要用户填的值
     * @param options 可选的登录意图；缺省沿用旧空表单语义
     * @return 插件本轮结果；插件不存在或未信任时返回可展示的失败
     */
    suspend fun login(
        context: Context,
        pluginId: String,
        inputs: Map<String, String> = emptyMap(),
        options: LoginOptions? = null,
        instanceId: String = "",
    ): LoginResult {
        val appContext = context.applicationContext
        val plugin = findPlugin(appContext, pluginId)
            ?: return LoginResult.Failure("插件未加载，请重新扫描")
        if (!plugin.trusted) {
            return LoginResult.Failure("插件已停止使用，请先信任再登录")
        }

        // 插件自己的异常不能打到 UI 上：契约要求它返回 Failure，
        // 但第三方插件未必守规矩，这里兜一层并给出可读原因。
        //
        // 必须切到 IO：JS 插件的调用要等 HTTP 往返，内部是阻塞式等专用线程返回，
        // 直接在调用方线程（通常是主线程）跑会把界面卡到超时。
        return withContext(Dispatchers.IO) {
            runCatching {
                plugin.plugin.login(
                    HostPluginContext(pluginId, appContext, instanceId),
                    inputs,
                    options,
                )
            }.getOrElse { e ->
                LoginResult.Failure("插件登录时出错：${e.message ?: e::class.simpleName}")
            }
        }
    }

    /**
     * 查询插件当前登录态；失败按「未登录」处理，避免 UI 卡在没有状态。
     *
     * 未信任时不进插件代码：撤销信任只是给已加载实例打标记，实例本身还在，
     * 继续调用就等于「已经让用户停用了，却还在执行插件的代码、还能碰凭据」。
     */
    suspend fun authState(
        context: Context,
        pluginId: String,
        instanceId: String = "",
    ): AuthState? {
        val appContext = context.applicationContext
        val plugin = findPlugin(appContext, pluginId) ?: return AuthState.LoggedOut
        if (!plugin.trusted) return AuthState.LoggedOut
        // 同 login：插件调用内部会等 HTTP 往返，不能占着调用方线程。
        // 失败返回 null 而不是 LoggedOut：那是「这次问不出来」，
        // 若当成插件给出的结论，界面就会在用户明明登录着的时候显示未登录
        return withContext(Dispatchers.IO) {
            runCatching {
                plugin.plugin.authState(HostPluginContext(pluginId, appContext, instanceId))
            }.getOrElse {
                AppLogger.warn("插件 $pluginId 的 authState 调用失败：${it.message ?: it::class.simpleName}")
                null
            }
        }
    }

    /**
     * 让插件清理自己名下的凭据。
     *
     * 未信任时同样不调用插件：用户要的是「别再用它了」，
     * 这时候再跑它的登出逻辑，等于让一个已被停用的插件继续接触凭据。
     * 真要清干净，走详情页的「清除凭据」，那是宿主直接删库。
     */
    suspend fun logout(context: Context, pluginId: String, instanceId: String = "") {
        val appContext = context.applicationContext
        val plugin = findPlugin(appContext, pluginId) ?: return
        if (!plugin.trusted) return
        withContext(Dispatchers.IO) {
            runCatching {
                plugin.plugin.logout(HostPluginContext(pluginId, appContext, instanceId))
            }
        }
    }

    // ---- 详情页 ----

    /**
     * 插件自己在详情页要展示的内容。
     *
     * 插件未加载、未信任或抛异常时返回 null：详情页还有宿主固定的通用信息与通用操作，
     * 不该因为插件自己出错就整页打不开；未信任的更不该再被调用。
     */
    suspend fun detailUi(
        context: Context,
        pluginId: String,
        instanceId: String = "",
    ): PluginNode? {
        val appContext = context.applicationContext
        val plugin = findPlugin(appContext, pluginId) ?: return null
        if (!plugin.trusted) return null
        return withContext(Dispatchers.IO) {
            runCatching {
                plugin.plugin.detailUi(HostPluginContext(pluginId, appContext, instanceId))
            }.getOrNull()
        }
    }

    /**
     * 插件顶栏/通知卡片。
     *
     * 与 [detailUi] 同样的信任与异常边界：未加载/未信任/抛异常返回 null，
     * 由调用方把「问不出来」与「明确没有卡片」区分开。
     */
    suspend fun headerUi(
        context: Context,
        pluginId: String,
        instanceId: String = "",
    ): List<HeaderCard>? {
        val appContext = context.applicationContext
        val plugin = findPlugin(appContext, pluginId) ?: return null
        if (!plugin.trusted) return null
        return withContext(Dispatchers.IO) {
            runCatching {
                plugin.plugin.headerUi(HostPluginContext(pluginId, appContext, instanceId))
            }.getOrNull()
        }
    }

    /**
     * 沉浸页运行时地址（`webPage(options)`）。
     *
     * 与 [headerUi] 相同的信任与异常边界：未加载/未信任/抛异常返回 null，
     * 调用方回退到 manifest/包内页面，并把可读原因留给日志。
     */
    suspend fun webPage(
        context: Context,
        pluginId: String,
        instanceId: String = "",
        budgetMs: Long = 0,
        route: String = "",
    ): String? {
        val appContext = context.applicationContext
        val plugin = findPlugin(appContext, pluginId) ?: return null
        if (!plugin.trusted) return null
        return withContext(Dispatchers.IO) {
            runCatching {
                val hostContext = HostPluginContext(pluginId, appContext, instanceId)
                // 传了站内位置就走带路由的入口；空串保持旧调用形状
                if (route.isEmpty()) {
                    plugin.plugin.webPage(hostContext, budgetMs)
                } else {
                    plugin.plugin.webPageRoute(hostContext, budgetMs, route)
                }
            }.getOrNull()
        }
    }

    /**
     * 运行期下发给插件网页的配置（`webConfig(instanceId)`）。
     *
     * 与 [webPage] 相同的信任与异常边界：未加载 / 未信任 / 抛异常返回 null，
     * 详情页照常加载，网页里读到的 `window.lifeboard.config` 为 null。
     * 64 KiB 限长与超时由宿主服务层统一处理，这里只做参数绑定。
     */
    suspend fun webConfig(
        context: Context,
        pluginId: String,
        instanceId: String = "",
    ): String? {
        val appContext = context.applicationContext
        val plugin = findPlugin(appContext, pluginId) ?: return null
        if (!plugin.trusted) return null
        return withContext(Dispatchers.IO) {
            runCatching {
                plugin.plugin.webConfig(
                    HostPluginContext(pluginId, appContext, instanceId),
                    instanceId,
                )
            }.getOrNull()
        }
    }

    /**
     * 用户在详情页点了插件自己的按钮。
     *
     * [ActionResult.TriggerSync] 由本类接管：插件拿不到数据库入口，手动同步必须走
     * 宿主既有的采集链路（`DailyAggregateWorker` → `SourceProviderRegistry` → `metric` 表），
     * 否则健康度、去重与量纲校验都会被绕过。
     *
     * 用 [DailyAggregateWorker.collectNow] 而不是 `runNow`：后者只是入队，
     * 写库完成时间不确定，用户点完按钮立刻读库会拿到旧值，表现为「点一次没反应」。
     * 写完后再重新问一次 [detailUi]，插件返回的区块就能反映最新数据。
     */
    suspend fun onAction(
        context: Context,
        pluginId: String,
        actionId: String,
        value: String? = null,
        instanceId: String = "",
    ): ActionResult = try {
        onActionChecked(context, pluginId, actionId, value, instanceId)
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: Throwable) {
        ActionResult.ShowMessage("插件处理操作时出错：${e.message ?: e::class.simpleName}")
    }

    /** 核心自动化使用的入口：插件缺失、未信任、脚本异常和同步失败均须失败。 */
    suspend fun onActionChecked(
        context: Context,
        pluginId: String,
        actionId: String,
        value: String? = null,
        instanceId: String = "",
    ): ActionResult {
        val appContext = context.applicationContext
        val plugin = findPlugin(appContext, pluginId)
            ?: error("插件未加载，请重新扫描")
        check(plugin.trusted) { "插件已停止使用，请先信任再操作" }

        val result = withContext(Dispatchers.IO) {
            plugin.plugin.onAction(
                HostPluginContext(pluginId, appContext, instanceId),
                actionId,
                value,
            )
        }
        if (result !is ActionResult.TriggerSync) return result
        if (!DailyAggregateWorker.collectNow(appContext)) {
            AppLogger.warn("插件 $pluginId 手动同步未成功，详见运行日志")
            error("同步未完成，请检查登录状态与网络后重试")
        }
        return ActionResult.RefreshUi(detailUi(appContext, pluginId, instanceId))
    }

    /**
     * 插件在一次调用进行中推送的文本增量。
     *
     * 热流、无重放：未加载的插件返回空流，调用方**必须**在发起调用前订阅，
     * 否则开头的片段会丢。未实现 [StreamingSourcePlugin] 的插件同样返回空流，
     * 调用方不必区分「支持 / 不支持」。
     */
    fun streamDeltas(context: Context, pluginId: String): Flow<String> =
        (findPlugin(context.applicationContext, pluginId)?.plugin as? StreamingSourcePlugin)
            ?.streamDeltas ?: emptyFlow()

    // ---- 实例 ----

    /**
     * 该插件当前需要展示/采集的账号实例。
     *
     * 默认账号在升级后可能还没有 `plugin_instance` 行，这里按默认账号兜底返回，
     * 但对已被用户软删的账号不会复活（规则集中在 [PluginInstances]）。
     */
    suspend fun instances(context: Context, pluginId: String): List<PluginInstanceRecord> =
        PluginInstances.list(context.applicationContext, pluginId)

    // ---- 会话 ----

    /**
     * 启动会话。
     *
     * 与采集链路互不影响：未信任、未加载或插件明确拒绝时返回 false，
     * 界面据此保持「会话未连接」，不伪造一个空对话。
     */
    suspend fun sessionStart(
        context: Context,
        pluginId: String,
        config: SessionConfig,
        instanceId: String = "",
    ): Boolean {
        val appContext = context.applicationContext
        val plugin = findPlugin(appContext, pluginId) ?: return false
        if (!plugin.trusted) return false
        return withContext(Dispatchers.IO) {
            runCatching {
                plugin.plugin.onSessionStart(
                    HostPluginContext(pluginId, appContext, instanceId),
                    config,
                )
            }.getOrElse {
                AppLogger.warn("插件 $pluginId 启动会话失败：${it.message ?: it::class.simpleName}")
                false
            }
        }
    }

    /** 投递一次会话操作；异常按「继续」降级，避免把插件故障当成用户取消 */
    suspend fun sessionEvent(
        context: Context,
        pluginId: String,
        event: SessionEvent,
        instanceId: String = "",
    ): SessionAction {
        val appContext = context.applicationContext
        val plugin = findPlugin(appContext, pluginId) ?: return SessionAction.Continue
        if (!plugin.trusted) return SessionAction.Stop("插件已停止使用")
        return withContext(Dispatchers.IO) {
            runCatching {
                plugin.plugin.onSessionEvent(
                    HostPluginContext(pluginId, appContext, instanceId),
                    event,
                )
            }.getOrElse {
                AppLogger.warn("插件 $pluginId 处理会话事件失败：${it.message ?: it::class.simpleName}")
                SessionAction.Continue
            }
        }
    }

    /** 结束会话；插件未加载或未信任时什么都不做 */
    suspend fun sessionStop(context: Context, pluginId: String, instanceId: String = "") {
        val appContext = context.applicationContext
        val plugin = findPlugin(appContext, pluginId) ?: return
        if (!plugin.trusted) return
        withContext(Dispatchers.IO) {
            runCatching {
                plugin.plugin.onSessionStop(HostPluginContext(pluginId, appContext, instanceId))
            }.onFailure {
                AppLogger.warn("插件 $pluginId 停止会话失败：${it.message ?: it::class.simpleName}")
            }
        }
    }

    /**
     * 会话推送监听；插件未加载时静默忽略。
     *
     * @param onClosed 插件侧主动关闭会话时的额外回调（Android 用它撤掉常驻通知）。
     *   `listener` 为 null（解绑）时不会触发。
     */
    fun setSessionUiListener(
        context: Context,
        pluginId: String,
        listener: ((SessionUiEvent) -> Unit)?,
        onClosed: (() -> Unit)? = null,
    ) {
        val plugin = findPlugin(context.applicationContext, pluginId)?.plugin ?: return
        plugin.setSessionUiListener(
            if (listener == null) {
                null
            } else {
                { event ->
                    listener(event)
                    if (event is SessionUiEvent.Closed) onClosed?.invoke()
                }
            },
        )
    }

    // ---- 安装 ----

    /**
     * 从用户选中的文件安装插件。
     *
     * **只接受 `.jsplugin`**，但入口只拦明确是旧格式的 `.apk`：用户手里可能还留着
     * 这种包，提前给「格式不支持」比走到解包再报错更清楚。
     * 其他后缀不在这里拦——系统文件选择器有时不给 DISPLAY_NAME，
     * 名称里没有后缀会被误判，交给解包校验按真实内容判断。
     *
     * 安装**不等于**信任：装完只是进了待处理列表，脚本一行都不会执行。
     */
    suspend fun install(context: Context, uri: Uri): InstallOutcome {
        val appContext = context.applicationContext
        val name = (JsPluginInstallService.displayName(appContext, uri) ?: uri.lastPathSegment.orEmpty())
            .lowercase()

        // 只拦「明确知道是旧格式」的 APK。系统文件选择器的 Recent 列表可能拿不到
        // DISPLAY_NAME（只剩 `document:123` 这类路径段），据此判断后缀会把合法
        // `.jsplugin` 也拒掉；没有后缀时交给解包校验，报错同样清楚。
        if (name.endsWith(".apk")) {
            return InstallOutcome.Failed(
                "只支持 ${JsPluginLoader.SUFFIX} 插件包，" +
                    "APK 格式的插件已不再支持"
            )
        }

        return when (val outcome = JsPluginInstallService.installFromUri(appContext, uri)) {
            is com.lifeboard.shared.plugin.js.JsPluginInstallService.Outcome.Installed -> {
                com.lifeboard.server.storage.PluginPackageRecords.recordPendingFromArchive(
                    appContext,
                    outcome.archiveName,
                )
                InstallOutcome.Installed(outcome.archiveName, outcome.info)
            }
            is com.lifeboard.shared.plugin.js.JsPluginInstallService.Outcome.Conflict ->
                InstallOutcome.Conflict(
                    existingArchiveName = outcome.existingArchiveName,
                    existing = outcome.existing,
                    incomingArchiveName = outcome.incomingArchiveName,
                    incoming = outcome.incoming,
                    stagedFile = outcome.staged,
                )
            is com.lifeboard.shared.plugin.js.JsPluginInstallService.Outcome.Failed ->
                InstallOutcome.Failed(outcome.reason)
        }
    }

    /** 用户确认覆盖后落盘 */
    suspend fun confirmOverwrite(context: Context, staged: File, archiveName: String): Boolean {
        val appContext = context.applicationContext
        val ok = JsPluginInstallService.confirmOverwrite(appContext, staged, archiveName)
        if (ok) {
            com.lifeboard.server.storage.PluginPackageRecords.recordPendingFromArchive(
                appContext,
                archiveName,
            )
        }
        return ok
    }

    /** 放弃一次待确认的安装 */
    fun discardInstall(staged: File) {
        JsPluginInstallService.discard(staged)
    }

    // ---- 查找 ----

    /**
     * 按 pluginId 找到插件实例。
     *
     * 对外公开是因为详情页要读插件的指标声明与 `credentialSpec`（渲染通用信息区），
     * 而这两项在 [LoadedPlugin] 上，没有别的方式拿到。
     */
    fun findPlugin(context: Context, pluginId: String): LoadedPlugin? =
        JsPluginLoader.find(context.applicationContext, pluginId)
}

/**
 * 一次安装的结果。
 *
 * 保留 sealed 结构而不是直接返回布尔值：UI 的动作是三种，成功就刷新列表、
 * 冲突就弹覆盖确认、失败就显示原因，每种都要带不同的数据。
 */
sealed class InstallOutcome {

    /** 已落盘、待用户信任 */
    data class Installed(
        val archiveName: String,
        val info: PluginPackageInfo,
    ) : InstallOutcome()

    /** 同 id 插件已存在，等用户确认覆盖 */
    data class Conflict(
        val existingArchiveName: String,
        val existing: PluginPackageInfo,
        /** 覆盖后要落成的文件名，确认时原样传回 [PluginManager.confirmOverwrite] */
        val incomingArchiveName: String,
        val incoming: PluginPackageInfo,
        val stagedFile: File,
    ) : InstallOutcome()

    data class Failed(val reason: String) : InstallOutcome()
}

/**
 * 一个加载失败的插件条目。
 *
 * 留着 [reason] 是为了让用户能判断该删还是该重装，
 * 而不是只看到一个「加载失败」的哑条目。
 */
data class BrokenPluginEntry(
    val archiveName: String,
    val packageName: String,
    val reason: String,
)

/**
 * 一个等待用户信任的插件条目。
 *
 * @property identity 信任身份。为 null 表示连指纹都没有，UI 不该给信任按钮
 * @property unsigned 是否缺少指纹。缺指纹意味着「无法建立信任」，而非「等用户点头」
 */
data class PendingPluginEntry(
    val archiveName: String,
    val packageName: String,
    val versionName: String,
    val identity: PluginIdentity?,
    val unsigned: Boolean,
    val reason: String,
)

/**
 * 把插件的 `logo` 文件编码成 data URI，供列表与详情按原色渲染。
 *
 * 只读**已解包目录**里的那张图：包体本身是 ZIP，列表每刷新一次都解压不划算。
 * 超限/缺失/路径异常一律返回 null——图标是展示增强，不该让列表失败。
 */
internal fun pluginLogoDataUri(context: Context, loaded: LoadedPlugin): String? {
    val packageInfo = loaded.archive as? com.lifeboard.shared.plugin.js.JsPluginPackageInfo ?: return null
    val path = packageInfo.manifest.logo ?: return null
    val file = File(JsPluginLoader.pluginsDir(context), loaded.pluginId).resolve(path)
    if (!file.isFile) return null
    if (file.length() > MAX_LOGO_BYTES) return null
    val mime = when (file.extension.lowercase()) {
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "gif" -> "image/gif"
        else -> return null
    }
    val bytes = runCatching { file.readBytes() }.getOrNull() ?: return null
    return "data:$mime;base64," + android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
}

/** 图标上限，与 Rust `MAX_LOGO_BYTES` 一致。 */
private const val MAX_LOGO_BYTES = 128 * 1024L
