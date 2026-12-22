package com.lifeboard.app.sync

import android.content.Context
import android.util.Base64
import com.lifeboard.app.rust.RustCoreRuntime
import com.lifeboard.server.db.DatabaseProviders
import com.lifeboard.server.notice.CaptureRuleCache
import com.lifeboard.server.notice.ScreenCaptureAccessibilityService
import com.lifeboard.server.remind.RemindScheduler
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.platform.SecretCodec
import com.lifeboard.shared.platform.SettingsStore
import com.lifeboard.shared.repository.model.AppLogRecord
import kotlinx.coroutines.CancellationException
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * 本地备份/恢复需要的系统文件选择能力。
 *
 * 由界面层用 Storage Access Framework（SAF）实现：桥调用本身在 IO 线程，
 * 但选文件必须拉起 Activity 并等待结果，所以这里用挂起函数把它桥接回来。
 * `save` 返回 `null` 表示用户取消、`false` 表示写入失败、`true` 表示成功。
 */
internal interface SyncFileAccess {
    suspend fun save(suggestedName: String, bytes: ByteArray): Boolean?
    suspend fun open(): ByteArray?
}

/**
 * 壳层的同步入口（M3）。
 *
 * 与桌面 `CoreHost::call` 的分工一致：`sync.*` 不进核心 Dispatcher，由壳层处理。
 * 网络由 [OkHttpSyncTransport] 完成，合并与落地通过 `RustCoreRuntime.syncRun`
 * 交给核心——核心只信任「上次基线 + 本地状态 + 远端快照」，不关心通道。
 *
 * ## 未启用 Rust 核心时
 *
 * 同步编排依赖核心的导出/合并/落地，核心不可用时没有这条能力，
 * 返回明确的「当前内核不支持同步」，而不是让前端看到一个被当成断网的错误。
 */
internal class AndroidSyncService(
    context: Context,
    private val settings: SettingsStore,
    private val secret: SecretCodec,
) {

    private val appContext = context.applicationContext
    private val syncDir = File(appContext.filesDir, "sync")

    suspend fun handle(method: String, paramsJson: String?, files: SyncFileAccess?): String {
        val params = parseParams(paramsJson)
        return when (method) {
            "sync.config.get", "sync.status" -> ok(AndroidSyncConfig.status(settings))
            "sync.config.set" -> setConfig(params)
            "sync.test" -> test(params)
            "sync.run" -> runSync()
            "sync.backup" -> cloudBackup()
            "sync.backups.list" -> cloudBackups()
            "sync.restore" -> cloudRestore(params)
            "sync.backup.local" -> localBackup(files)
            "sync.restore.local" -> localRestore(files)
            else -> err("SYNC_METHOD_NOT_FOUND", "未知同步方法：$method")
        }
    }

    private fun setConfig(params: JSONObject): String {
        val previous = AndroidSyncConfig.read(settings)
        val config = SyncConfig(
            channel = text(params, "channel")?.let(AndroidSyncConfig::normalizeChannel)
                ?: previous.channel,
            url = text(params, "url") ?: previous.url,
            user = text(params, "user") ?: previous.user,
            cfEndpoint = text(params, "cfEndpoint") ?: previous.cfEndpoint,
            cfSpace = text(params, "cfSpace") ?: previous.cfSpace,
            auto = if (params.has("auto") && !params.isNull("auto")) {
                params.optBoolean("auto")
            } else {
                previous.auto
            },
            intervalHours = if (params.has("intervalHours") && !params.isNull("intervalHours")) {
                params.optInt("intervalHours").coerceIn(1, 168)
            } else {
                previous.intervalHours
            },
        )
        AndroidSyncConfig.write(settings, config)
        // 空串表示清除凭据；只有参数里真的带了才改
        text(params, "password")?.let {
            AndroidSyncConfig.writePassword(settings, secret, it)
        }
        text(params, "cfToken")?.let {
            AndroidSyncConfig.writeToken(settings, secret, it)
        }
        text(params, "scopes")?.let {
            AndroidSyncConfig.writeScopes(settings, it)
        }
        return ok(AndroidSyncConfig.status(settings))
    }

    private fun test(params: JSONObject): String {
        val stored = AndroidSyncConfig.read(settings)
        val effective = SyncConfig(
            channel = text(params, "channel")?.let(AndroidSyncConfig::normalizeChannel)
                ?: stored.channel,
            url = text(params, "url") ?: stored.url,
            user = text(params, "user") ?: stored.user,
            cfEndpoint = text(params, "cfEndpoint") ?: stored.cfEndpoint,
            cfSpace = text(params, "cfSpace") ?: stored.cfSpace,
            auto = stored.auto,
            intervalHours = stored.intervalHours,
        )
        val (password, token) = credentials(params)
        validate(effective, token)?.let { (code, message) -> return err(code, message) }

        val transport = buildTransport(effective, password, token)
            ?: return err("SYNC_TRANSPORT_ERROR", "同步通道未配置")
        val root = rootOf(effective)
        transport.ensureDir(root).let { if (!isOk(it)) return fromTransport(it) }
        val list = transport.get(AndroidSyncConfig.joinUrl(root, "devices.json"))
        if (!isOk(list)) return fromTransport(list)

        val name = if (effective.channel == AndroidSyncConfig.CHANNEL_CLOUDFLARE) {
            "Cloudflare"
        } else {
            "WebDAV"
        }
        return ok(JSONObject().put("message", "$name 连接成功"))
    }

    private suspend fun runSync(): String {
        if (!RustCoreRuntime.available) {
            return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        }
        val stored = AndroidSyncConfig.read(settings)
        val (password, token) = credentials(null)
        validate(stored, token)?.let { (code, message) -> return err(code, message) }

        val transport = buildTransport(stored, password, token)
            ?: return err("SYNC_TRANSPORT_ERROR", "同步通道未配置")
        val device = AndroidSyncConfig.deviceId(settings)
        val base = AndroidSyncConfig.readBase(syncDir)

        val response = applyWithPlatformSync {
            RustCoreRuntime.syncRun(transport, rootOf(stored), device, base)
        } ?: return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        val result = runCatching { JSONObject(response) }.getOrNull()
            ?: return err("SYNC_CODEC_ERROR", "同步结果不是合法 JSON")

        if (!result.optBoolean("ok")) {
            val error = result.optJSONObject("error")
            val code = error?.optString("code").orEmpty().ifEmpty { "SYNC_UNKNOWN" }
            val message = error?.optString("message").orEmpty().ifEmpty { "同步失败" }
            AndroidSyncConfig.recordFailure(settings, message)
            log("WARN", "同步失败：$message")
            return err(code, message)
        }

        val merged = runCatching {
            Base64.decode(result.optString("merged"), Base64.NO_WRAP)
        }.getOrNull() ?: return err("SYNC_CODEC_ERROR", "同步基线解码失败")
        runCatching { AndroidSyncConfig.writeBase(syncDir, merged) }
            .onFailure { return err("SYNC_BASE_WRITE_FAILED", "写入本地同步基线失败：${it.message}") }

        val stats = JSONObject()
            .put("rows", result.optInt("rows"))
            .put("conflicts", result.optInt("conflicts"))
            .put("conflictItems", result.optJSONArray("conflictItems") ?: JSONArray())
            .put("deleted", result.optInt("deleted"))
            .put("devices", result.optInt("devices"))
            .put("at", AndroidSyncConfig.nowMillis())

        // 插件包单独一条内容寻址通道：失败不阻断数据同步，只把原因带回界面
        if (AndroidSyncConfig.readScopes(settings).split(',').any { it.trim() == "pluginPackages" }) {
            try {
                val packages = PluginPackageSync(
                    com.lifeboard.shared.plugin.fs.AndroidPluginFileSystem(appContext.filesDir),
                    transport,
                    onPackageWritten = { archiveName ->
                        com.lifeboard.server.storage.PluginPackageRecords
                            .recordPendingFromArchive(appContext, archiveName)
                    },
                ).run(rootOf(stored), device)
                stats.put("packagesUploaded", packages.uploaded)
                stats.put("packagesDownloaded", packages.downloaded)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                val message = e.message ?: e.javaClass.simpleName
                log("WARN", "插件包同步失败：$message")
                stats.put("packagesError", message)
            }
        }

        AndroidSyncConfig.recordSuccess(settings, stats)
        log(
            "INFO",
            "同步完成：${stats.optInt("rows")} 行，${stats.optInt("devices")} 台设备，" +
                "冲突 ${stats.optInt("conflicts")}",
        )
        return ok(stats)
    }

    /** 备份当前状态到云端。 */
    private fun cloudBackup(): String {
        if (!RustCoreRuntime.available) return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        val (channel, channelError) = channel()
        if (channel == null) return channelError!!
        val device = AndroidSyncConfig.deviceId(settings)
        val response = RustCoreRuntime.syncBackup(channel.transport, channel.root, device, "manual")
            ?: return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        return backupsEnvelope(response)
    }

    /** 列出云端备份。 */
    private fun cloudBackups(): String {
        if (!RustCoreRuntime.available) return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        val (channel, channelError) = channel()
        if (channel == null) return channelError!!
        val device = AndroidSyncConfig.deviceId(settings)
        val response = RustCoreRuntime.syncBackupsList(channel.transport, channel.root, device)
            ?: return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        return backupsEnvelope(response)
    }

    /** 从云端备份恢复。 */
    private suspend fun cloudRestore(params: JSONObject): String {
        val id = text(params, "id")?.takeIf { it.isNotBlank() }
            ?: return err("SYNC_BACKUP_ID_REQUIRED", "请选择要恢复的备份")
        if (!RustCoreRuntime.available) return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        val (channel, channelError) = channel()
        if (channel == null) return channelError!!
        val device = AndroidSyncConfig.deviceId(settings)
        val response = applyWithPlatformSync {
            RustCoreRuntime.syncRestore(channel.transport, channel.root, device, id)
        } ?: return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        return restoreEnvelope(response)
    }

    /** 本地备份：导出统一 `.lbbackup.zip`，交给界面层用 SAF 写文件。 */
    private suspend fun localBackup(files: SyncFileAccess?): String {
        val access = files ?: return err("SYNC_FILE_UNAVAILABLE", "当前界面不支持选择文件")
        if (!RustCoreRuntime.available) return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        val device = AndroidSyncConfig.deviceId(settings)
        val response = RustCoreRuntime.syncExportLocal(device)
            ?: return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        val core = parseEnvelope(response)
            ?: return err("SYNC_CODEC_ERROR", "导出结果不是合法 JSON")
        if (!core.optBoolean("ok")) return passError(core)
        val bytes = runCatching {
            Base64.decode(core.optString("data"), Base64.NO_WRAP)
        }.getOrNull() ?: return err("SYNC_CODEC_ERROR", "导出数据解码失败")

        val name = core.optString("name").ifEmpty {
            "lifeboard-backup-${System.currentTimeMillis()}.lbbackup.zip"
        }
        return when (access.save(name, bytes)) {
            null -> ok(JSONObject().put("cancelled", true))
            true -> ok(JSONObject().put("cancelled", false).put("size", bytes.size).put("name", name))
            false -> err("SYNC_IO_ERROR", "写入备份文件失败")
        }
    }

    /** 本地恢复：`.lbbackup.zip` 校验暂存后重启应用应用；旧 `.json.gz` 快照保留兼容。 */
    private suspend fun localRestore(files: SyncFileAccess?): String {
        val access = files ?: return err("SYNC_FILE_UNAVAILABLE", "当前界面不支持选择文件")
        if (!RustCoreRuntime.available) return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        val bytes = access.open() ?: return ok(JSONObject().put("cancelled", true))
        val isZip = bytes.size >= 4 &&
            bytes[0] == 0x50.toByte() && bytes[1] == 0x4B.toByte() &&
            bytes[2] == 0x03.toByte() && bytes[3] == 0x04.toByte()

        if (!isZip) {
            // 旧 .json.gz 快照：恢复前把当前状态写到本地安全备份
            val export = RustCoreRuntime.syncExportLocal(AndroidSyncConfig.deviceId(settings))
                ?: return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
            val current = parseEnvelope(export)
                ?: return err("SYNC_CODEC_ERROR", "无法读取恢复前备份")
            if (!current.optBoolean("ok")) return passError(current)
            runCatching {
                val data = current.getString("data")
                require(data.isNotEmpty()) { "备份内容为空" }
                syncDir.mkdirs()
                File(syncDir, "before-restore.json.gz").writeBytes(Base64.decode(data, Base64.NO_WRAP))
            }.onFailure {
                return err("SYNC_IO_ERROR", "无法保存恢复前备份：${it.message}")
            }
        }

        val response = applyWithPlatformSync {
            RustCoreRuntime.syncImportLocal(bytes)
        } ?: return err("SYNC_UNAVAILABLE", "当前内核不支持同步")
        val core = parseEnvelope(response)
            ?: return err("SYNC_CODEC_ERROR", "恢复结果不是合法 JSON")
        if (!core.optBoolean("ok")) return passError(core)
        if (core.optBoolean("staged") || core.optBoolean("restartRequired")) {
            return ok(
                JSONObject()
                    .put("cancelled", false)
                    .put("staged", true)
                    .put("restartRequired", true)
                    .put("backupName", core.optString("backupName"))
                    .put("rows", 0)
                    .put("schema", core.optInt("schema"))
                    .put("blobsRestored", core.optInt("blobsRestored"))
                    .put("containsSecrets", core.optBoolean("containsSecrets")),
            )
        }
        return restoreEnvelope(response)
    }

    /**
     * 核心可能已提交数据，再因上传或基线写入失败返回错误，因此在调用结束时补平台联动。
     * 必须在 IO 线程执行；旧任务 ID 要在落库前读取，才能撤销被删除、停用或重新编号的闹钟。
     */
    private suspend fun applyWithPlatformSync(operation: () -> String?): String? {
        val previousTaskIds = runCatching {
            DatabaseProviders.taskStore(appContext).getAll().map { it.id }
        }.onFailure {
            if (it is CancellationException) throw it
            AppLogger.error("同步前读取任务闹钟列表失败", it)
        }.getOrDefault(emptyList())
        return try {
            operation()
        } finally {
            // 这些平台动作独立尝试，单项失败不影响其他联动或已完成的数据落库。
            runCatching { CaptureRuleCache.invalidate() }
                .onFailure { AppLogger.error("同步后刷新通知采集规则缓存失败", it) }
            runCatching { ScreenCaptureAccessibilityService.notifyRulesChanged() }
                .onFailure { AppLogger.error("同步后刷新读屏采集规则失败", it) }
            previousTaskIds.forEach { taskId ->
                runCatching { RemindScheduler.cancelTask(appContext, taskId) }
                    .onFailure { AppLogger.error("同步后取消旧任务闹钟失败：$taskId", it) }
            }
            runCatching { RemindScheduler.rescheduleAll(appContext) }
                .onFailure { AppLogger.error("同步后重排任务闹钟失败", it) }
        }
    }

    /** 把核心的备份结果转成桥的 `{backups:[...]}` 回包。 */
    private fun backupsEnvelope(response: String): String {
        val core = parseEnvelope(response)
            ?: return err("SYNC_CODEC_ERROR", "备份结果不是合法 JSON")
        if (!core.optBoolean("ok")) return passError(core)
        return ok(JSONObject().put("backups", core.optJSONArray("backups") ?: JSONArray()))
    }

    /** 把核心的恢复结果转成桥回包；顺带更新本地同步基线。 */
    private fun restoreEnvelope(response: String): String {
        val core = parseEnvelope(response)
            ?: return err("SYNC_CODEC_ERROR", "恢复结果不是合法 JSON")
        if (!core.optBoolean("ok")) return passError(core)
        val base = runCatching {
            Base64.decode(core.optString("base"), Base64.NO_WRAP)
        }.getOrNull()
        base?.let { AndroidSyncConfig.writeBase(syncDir, it) }
        return ok(JSONObject().put("rows", core.optInt("rows")).put("cancelled", false))
    }

    private fun passError(core: JSONObject): String {
        val error = core.optJSONObject("error")
        val code = error?.optString("code").orEmpty().ifEmpty { "SYNC_UNKNOWN" }
        val message = error?.optString("message").orEmpty().ifEmpty { "同步失败" }
        return err(code, message)
    }

    private fun parseEnvelope(response: String): JSONObject? =
        runCatching { JSONObject(response) }.getOrNull()

    private class Channel(val transport: OkHttpSyncTransport, val root: String)

    /** 读取并校验配置；失败时返回可直接回给前端的错误信封。 */
    private fun channel(): Pair<Channel?, String?> {
        val stored = AndroidSyncConfig.read(settings)
        val (password, token) = credentials(null)
        validate(stored, token)?.let { (code, message) -> return null to err(code, message) }
        val transport = buildTransport(stored, password, token)
            ?: return null to err("SYNC_TRANSPORT_ERROR", "同步通道未配置")
        return Channel(transport, rootOf(stored)) to null
    }

    /** 读密码与令牌；参数里给了非空值优先用参数（测试连接时可选覆盖）。 */
    private fun credentials(params: JSONObject?): Pair<String, String> {
        val password = params?.let { text(it, "password") }?.takeIf { it.isNotEmpty() }
            ?: AndroidSyncConfig.readPassword(settings, secret)
        val token = params?.let { text(it, "cfToken") }?.takeIf { it.isNotEmpty() }
            ?: AndroidSyncConfig.readToken(settings, secret)
        return password to token
    }

    private fun validate(config: SyncConfig, token: String): Pair<String, String>? {
        if (config.channel == AndroidSyncConfig.CHANNEL_CLOUDFLARE) {
            if (config.cfEndpoint.trim().isEmpty()) {
                return "SYNC_NOT_CONFIGURED" to "请先填写 Cloudflare Worker 地址"
            }
            if (config.cfSpace.trim().isEmpty()) {
                return "SYNC_NOT_CONFIGURED" to "请先填写同步空间名"
            }
            if (token.isEmpty()) {
                return "SYNC_NOT_CONFIGURED" to "请先填写 Cloudflare 同步令牌"
            }
        } else if (config.url.trim().isEmpty()) {
            return "SYNC_NOT_CONFIGURED" to "请先填写 WebDAV 地址"
        }
        return null
    }

    private fun buildTransport(
        config: SyncConfig,
        password: String,
        token: String,
    ): OkHttpSyncTransport? = when {
        config.channel == AndroidSyncConfig.CHANNEL_CLOUDFLARE && token.isEmpty() -> null
        else -> OkHttpSyncTransport(config.channel, config.user, password, token)
    }

    private fun rootOf(config: SyncConfig): String =
        if (config.channel == AndroidSyncConfig.CHANNEL_CLOUDFLARE) {
            AndroidSyncConfig.cloudflareRoot(config)
        } else {
            AndroidSyncConfig.webdavRoot(config.url)
        }

    private fun isOk(envelope: String): Boolean =
        runCatching { JSONObject(envelope).optBoolean("ok") }.getOrDefault(false)

    /** 把传输层的错误信封翻成桥的统一错误信封。 */
    private fun fromTransport(envelope: String): String {
        val object0 = runCatching { JSONObject(envelope) }.getOrNull()
        val message = object0?.optString("message").orEmpty().ifEmpty { "同步传输失败" }
        return err("SYNC_TRANSPORT_ERROR", message)
    }

    /**
     * 同步结果写 `app_log`（tag = sync）。
     *
     * 直接写库而不是走 `AppLogger`：后者的 tag 固定取调用方类名，
     * 而这里要的是与采集/插件区分开的固定 `sync` 标签，便于日志页筛选。
     */
    private suspend fun log(level: String, message: String) {
        runCatching {
            DatabaseProviders.logStore(appContext).insertAppLog(
                AppLogRecord(
                    level = level,
                    tag = "sync",
                    location = "AndroidSyncService",
                    message = message,
                    time = System.currentTimeMillis(),
                ),
            )
        }
    }

    private fun parseParams(paramsJson: String?): JSONObject {
        if (paramsJson.isNullOrBlank() || paramsJson.trim() == "null") return JSONObject()
        return runCatching { JSONObject(paramsJson) }.getOrDefault(JSONObject())
    }

    private fun text(params: JSONObject, key: String): String? =
        if (params.has(key) && !params.isNull(key)) params.optString(key) else null

    private fun ok(result: Any?): String =
        JSONObject().put("ok", true).put("result", result ?: JSONObject.NULL).toString()

    private fun err(code: String, message: String): String = JSONObject()
        .put("ok", false)
        .put("error", JSONObject().put("code", code).put("message", message))
        .toString()
}
