package com.lifeboard.app.rust

import android.content.Context
import com.lifeboard.server.db.DatabaseProviders
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.platform.FilePicker
import com.lifeboard.shared.platform.PlatformDependencies
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import uniffi.lifeboard_core.CoreConfig
import uniffi.lifeboard_core.CoreHandle
import uniffi.lifeboard_core.HostPlugins
import uniffi.lifeboard_core.HostSyncTransport

/**
 * Rust 核心的单例入口（Phase 6.2b，2026-12-01 起为默认）。
 *
 * ## 什么时候用
 *
 * 唯一的业务实现，没有 Kotlin 回落：本机确实加载不到 `.so`（架构未覆盖、
 * 构建缺产物）时核心直接不可用，桥调用返回 `CORE_UNAVAILABLE`，由日志留下原因。
 * 不再保留第二套 Kotlin 业务实现——同一功能两套口径的维护成本高于一次明确失败。
 *
 * ## 线程约束
 *
 * `CoreHandle.bridgeCall` 是同步调用，内部会回调平台能力。**只能在 IO 线程调**，
 * 见 [AndroidHostCallbacks] 的说明。
 *
 * ## 已知过渡限制
 *
 * 当前与 Kotlin 桥并存（Kotlin 侧服务仍会装配），同一进程会出现两个 SQLite
 * 连接：WAL 下靠文件锁串行，不会丢数据，但不是最终形态。等 6.3/6.4 把
 * 后台任务与 Provider 写路径全部收口到核心后，Rust 模式才不再装配 Kotlin 服务。
 */
object RustCoreRuntime {

    @Volatile
    private var handle: CoreHandle? = null

    @Volatile
    private var failure: String? = null

    /** 是否已成功启动；未启动的调用方应回退 Kotlin 桥。 */
    val available: Boolean
        get() = handle != null

    /** 核心启动失败原因，供调试页/日志查看；成功时为 `null`。 */
    val lastFailure: String?
        get() = failure

    /**
     * 系统文件选择：核心可能由无界面的 Application 拉起，界面出现后再绑定
     * 真实选择器（见 [AndroidHostFilePicker]）。
     */
    private val filePicker = AndroidHostFilePicker()

    /** 由 Activity 在 `onResume` / `onPause` 绑定与解绑。 */
    fun bindFilePicker(picker: FilePicker?) {
        filePicker.bind(picker)
    }

    /**
     * 幂等启动：首次成功即复用；已失败则不在本次进程内重试（避免每次调用都撞库）。
     *
     * 入口有两个：`LifeBoardApp`（含 Worker 拉起的无界面进程）与 `WebShellActivity`。
     * 网页能力由 [PluginWebRuntime] 提供进程级单例，因此从哪个入口启动都不影响
     * `http.fetch` / 插件网页是否可用。
     */
    fun ensureStarted(
        context: Context,
        deps: PlatformDependencies,
    ): Boolean {
        handle?.let { return true }
        if (failure != null) return false
        synchronized(this) {
            handle?.let { return true }
            if (failure != null) return false
            return try {
                val appContext = context.applicationContext
                val info = deps.appInfo
                val config = CoreConfig(
                    dbPath = appContext.getDatabasePath(DatabaseProviders.NAME).absolutePath,
                    packageId = info.packageId,
                    versionName = info.versionName,
                    appLabel = info.appLabel,
                    buildNumber = info.buildNumber,
                    osDescription = info.osDescription,
                    deviceDescription = info.deviceDescription,
                    minPlatform = info.minPlatform,
                    targetPlatform = info.targetPlatform,
                    updatedAt = info.updatedAt,
                )
                val plugins = HostPlugins(
                    AndroidHostPluginHost(deps.plugins),
                    AndroidHostPluginInvoker(deps.pluginInvoker),
                    AndroidHostPluginDetail(deps.pluginDetailStore),
                    AndroidHostPluginWeb(
                        PluginWebRuntime.backend(appContext, deps.plugins, deps.pluginInvoker),
                    ),
                    deps.pluginWidgets?.let(::AndroidHostPluginWidgets),
                )
                handle = CoreHandle.open(
                    config,
                    AndroidHostSettings(deps.settings),
                    AndroidHostCollection(deps.collection),
                    AndroidHostCapture(deps.capture),
                    filePicker,
                    plugins,
                )
                AppLogger.info("Rust 核心已启动（${config.versionName}）")
                true
            } catch (e: CancellationException) {
                throw e
            } catch (t: Throwable) {
                // 缺 .so、数据库被占用、迁移失败都会走到这里：记下来并回退，不崩溃
                failure = t.message ?: t.javaClass.simpleName
                AppLogger.error("Rust 核心启动失败，回退 Kotlin 桥：$failure", t)
                false
            }
        }
    }

    /**
     * 调一个桥方法；未启动返回 `null`，由调用方给统一的不可用回包。
     *
     * FFI 调用本身可能抛异常（回调异常转成的 `InternalException`、Rust panic 等），
     * 这里统一折成与业务失败一致的 `CORE_ERROR` 信封，保证前端 Promise 一定有回包、
     * 调用协程不会因未捕获异常把进程带崩（D.3）。
     */
    fun call(method: String, paramsJson: String?): String? {
        val core = handle ?: return null
        return try {
            core.bridgeCall(method, paramsJson)
        } catch (e: CancellationException) {
            // 生命周期取消不是业务失败；交给调用协程结束，不能伪造一个错误回包。
            throw e
        } catch (t: Throwable) {
            AppLogger.error("Rust 核心调用 $method 失败", t)
            errorEnvelope(CODE_CORE_ERROR, t.message ?: t.javaClass.simpleName)
        }
    }

    /**
     * 执行一次导出一合并一落地（M3 同步）。
     *
     * 网络由 [transport] 在本次调用的线程上完成，因此**必须在 IO 线程调**；
     * 未启动核心时返回 `null`，由调用方给出「当前内核不支持」而不是伪造成功。
     * 返回值是核心的 JSON 信封，与 `call` 的形态一致。
     */
    fun syncRun(
        transport: HostSyncTransport,
        root: String,
        deviceId: String,
        base: ByteArray?,
    ): String? {
        val core = handle ?: return null
        return try {
            core.syncRun(transport, root, deviceId, base)
        } catch (e: CancellationException) {
            throw e
        } catch (t: Throwable) {
            AppLogger.error("Rust 核心同步失败", t)
            errorEnvelope(CODE_CORE_ERROR, t.message ?: t.javaClass.simpleName)
        }
    }

    /** 备份当前状态到云端（`source`：manual / auto）。未启动核心返回 null。 */
    fun syncBackup(
        transport: HostSyncTransport,
        root: String,
        deviceId: String,
        source: String,
    ): String? = guarded("Rust 核心备份失败") {
        it.syncBackup(transport, root, deviceId, source)
    }

    /** 列出云端备份。 */
    fun syncBackupsList(
        transport: HostSyncTransport,
        root: String,
        deviceId: String,
    ): String? = guarded("Rust 核心读取备份列表失败") {
        it.syncBackupsList(transport, root, deviceId)
    }

    /** 从云端备份恢复。 */
    fun syncRestore(
        transport: HostSyncTransport,
        root: String,
        deviceId: String,
        backupId: String,
    ): String? = guarded("Rust 核心恢复失败") {
        it.syncRestore(transport, root, deviceId, backupId)
    }

    /** 导出本地快照（base64 gzip）。 */
    fun syncExportLocal(deviceId: String): String? = guarded("Rust 核心导出失败") {
        it.syncExportLocal(deviceId)
    }

    /** 用本地备份文件恢复。 */
    fun syncImportLocal(data: ByteArray): String? = guarded("Rust 核心导入失败") {
        it.syncImportLocal(data)
    }

    /**
     * 统一的同步类 FFI 调用包装：未启动返回 null；异常折成 CORE_ERROR 信封，
     * 保证前端一定有回包、进程不会因为未捕获异常被带走。
     */
    private fun guarded(tag: String, block: (CoreHandle) -> String): String? {
        val core = handle ?: return null
        return try {
            block(core)
        } catch (e: CancellationException) {
            throw e
        } catch (t: Throwable) {
            AppLogger.error(tag, t)
            errorEnvelope(CODE_CORE_ERROR, t.message ?: t.javaClass.simpleName)
        }
    }

    /** 与 Kotlin 桥 / Rust 桥一致的失败信封：`{"ok":false,"error":{code,message}}` */
    private fun errorEnvelope(code: String, message: String): String = buildJsonObject {
        put("ok", false)
        put(
            "error",
            buildJsonObject {
                put("code", code)
                put("message", message)
            },
        )
    }.toString()

    private const val CODE_CORE_ERROR = "CORE_ERROR"
}
