package com.lifeboard.shared.plugin

import com.lifeboard.plugin.api.AuthState
import com.lifeboard.plugin.api.LoginIntent
import com.lifeboard.plugin.api.LoginOptions
import com.lifeboard.plugin.api.LoginResult
import com.lifeboard.plugin.api.PluginHealth
import com.lifeboard.plugin.api.PluginNode
import com.lifeboard.shared.platform.CollectOutcome
import com.lifeboard.shared.platform.FilePicker
import com.lifeboard.shared.platform.PendingPlugin
import com.lifeboard.shared.platform.PluginDetailStore
import com.lifeboard.shared.platform.PluginHost
import com.lifeboard.shared.platform.PluginInstallResult
import com.lifeboard.shared.platform.PluginInvoker
import com.lifeboard.shared.platform.PluginSummary
import com.lifeboard.shared.service.ActionResultDto
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable

/**
 * 插件列表页的服务层（M5c-1）。
 *
 * ## 为什么单独一个文件
 *
 * `ApplicationServices` 已经超限，插件页的状态机（扫描、安装、信任、登录多轮）
 * 放进它只会让那个文件继续膨胀。这里只依赖平台契约，Compose 壳与 Web 壳都能复用。
 *
 * ## 安全边界：身份不由前端决定
 *
 * 「信任谁」= 包名 + 签名指纹，必须来自宿主自己扫出来的盘面。
 * 桥参数里只允许出现 `pluginId` / `archiveName`，服务层按它们反查快照，
 * 前端无法用一组自造的指纹把未授权签名「点」成已信任。
 */
class PluginPageService(
    private val host: PluginHost,
    private val invoker: PluginInvoker?,
    private val filePicker: FilePicker?,
    private val detailStore: PluginDetailStore? = null,
) {

    /** 上次 `page()` 的已装快照；信任/启停的身份从这里取 */
    private var installedSnapshot: List<PluginSummary> = emptyList()

    /** 上次 `page()` 的待处理快照；信任的身份从这里取 */
    private var pendingSnapshot: List<PendingPlugin> = emptyList()

    /** 覆盖安装冲突时的包名；`install()` 写入，`resolveOverwrite` 消费 */
    private var conflictPackage: String? = null

    /**
     * 对应桥方法 `plugin.page`。
     *
     * 一次扫描给齐三栏；登录态与健康度按 Compose 的口径逐插件补，
     * 单行失败或超时只影响该行文案，不影响整页。
     */
    suspend fun page(): PluginPageDto {
        val engine = runCatching { host.engineAvailable() }.getOrDefault(false)
        if (!engine) {
            installedSnapshot = emptyList()
            pendingSnapshot = emptyList()
            return PluginPageDto(engineUnavailable = true)
        }
        val installed = runCatching { host.refresh() }.getOrDefault(emptyList())
        val pending = runCatching { host.pending() }.getOrDefault(emptyList())
        val broken = runCatching { host.broken() }.getOrDefault(emptyList())
        installedSnapshot = installed
        pendingSnapshot = pending

        val rows = ArrayList<PluginRowDto>(installed.size)
        // 每行的健康度/登录态都要跑一次插件代码，个别插件会在 health() 里发网络请求。
        // 串行执行会把整页等到最慢的那个插件；并行 + 单行超时，最坏只牺牲该行文案。
        coroutineScope {
            val pendingRows = installed.map { summary -> async { summary.toRow() } }
            pendingRows.forEach { rows.add(it.await()) }
        }
        return PluginPageDto(
            engineUnavailable = false,
            installed = rows,
            pending = pending,
            broken = broken,
        )
    }

    /** 对应桥方法 `plugin.install`。弹系统文件选择器，安装后停在「待信任」 */
    suspend fun install(): PluginInstallResultDto {
        val picker = filePicker
            ?: return PluginInstallResultDto(FAILED, message = "当前环境不支持选择文件")
        val file = runCatching { picker.pickFile() }
            .getOrElse { return PluginInstallResultDto(FAILED, message = "选择文件失败：${it.message ?: "未知错误"}") }
            ?: return PluginInstallResultDto(CANCELLED)

        val outcome = runCatching { host.install(file) }.getOrElse {
            return PluginInstallResultDto(FAILED, message = "导入失败：${it.message ?: "未知错误"}")
        }
        return when (outcome) {
            is PluginInstallResult.Installed -> PluginInstallResultDto(
                kind = INSTALLED,
                packageName = outcome.packageName,
                versionName = outcome.versionName,
                message = "已导入 ${outcome.packageName}，确认指纹后才会启用",
            )

            is PluginInstallResult.Conflict -> {
                conflictPackage = outcome.packageName
                PluginInstallResultDto(
                    kind = CONFLICT,
                    packageName = outcome.packageName,
                    versionName = outcome.incomingVersionName,
                    existingVersionName = outcome.existingVersionName,
                )
            }

            is PluginInstallResult.Failed -> PluginInstallResultDto(
                kind = FAILED,
                message = outcome.reason,
            )
        }
    }

    /** 对应桥方法 `plugin.overwrite`。`confirm=false` 放弃这次覆盖并清掉暂存 */
    suspend fun resolveOverwrite(confirm: Boolean): Boolean {
        val packageName = conflictPackage
        conflictPackage = null
        if (!confirm) {
            runCatching { host.discardStaged() }
            return true
        }
        if (packageName == null) return false
        return runCatching { host.confirmOverwrite(packageName) }.getOrDefault(false)
    }

    /** 对应桥方法 `plugin.trust`。包名与指纹取自待处理快照，无签名不可信任 */
    suspend fun trust(archiveName: String): Boolean {
        val row = pendingSnapshot.firstOrNull { it.archiveName == archiveName }
            ?: runCatching { host.pending() }.getOrDefault(emptyList())
                .firstOrNull { it.archiveName == archiveName }
            ?: return false
        if (row.unsigned) return false
        return runCatching { host.trust(row.packageName, row.signatureHashes.toSet()) }.isSuccess
    }

    /** 对应桥方法 `plugin.deletePending`。待信任与坏包共用这一条删除路径 */
    suspend fun deletePending(archiveName: String): Boolean =
        runCatching { host.uninstallPending(archiveName) }.isSuccess

    /**
     * 对应桥方法 `plugin.enabled`。
     *
     * 开 = 按当前盘的签名重新信任，关 = 停止使用（保留包、数据与凭据）。
     * 指纹来自宿主快照，不接收前端传入。
     */
    suspend fun setEnabled(pluginId: String, enabled: Boolean): Boolean {
        if (!enabled) {
            return runCatching { host.revokeTrust(pluginId) }.isSuccess
        }
        val summary = installedSnapshot.firstOrNull { it.pluginId == pluginId }
            ?: runCatching { host.refresh() }.getOrDefault(emptyList())
                .firstOrNull { it.pluginId == pluginId }
            ?: return false
        return runCatching { host.trust(summary.packageName, summary.signatureHashes.toSet()) }.isSuccess
    }

    /** 对应桥方法 `plugin.uninstall` */
    suspend fun uninstall(pluginId: String, clearData: Boolean): Boolean =
        runCatching { host.uninstall(pluginId, clearData) }.isSuccess

    /** 对应桥方法 `plugin.clearData`：清数据但保留插件包与信任关系 */
    suspend fun clearData(pluginId: String): Boolean =
        runCatching { host.clearPluginData(pluginId) }.isSuccess

    /**
     * 对应桥方法 `plugin.sync`。
     *
     * 结果口径与 Compose 列表页一致：「没新数据」「未登录」都不算故障，
     * 只有真正的失败才 `ok=false`。
     */
    suspend fun sync(pluginId: String): ActionResultDto {
        val inv = invoker ?: return ActionResultDto(false, "插件能力未装配")
        val outcome = try {
            inv.collectNow(pluginId)
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (e: Throwable) {
            CollectOutcome.Failed(e.message ?: "同步失败")
        }
        return when (outcome) {
            is CollectOutcome.Success -> ActionResultDto(true, "同步完成，写入 ${outcome.written} 项")
            CollectOutcome.NoData -> ActionResultDto(true, "同步完成，这次没有拿到数据")
            CollectOutcome.NotLoggedIn -> ActionResultDto(false, "请先登录后再同步")
            is CollectOutcome.Failed -> ActionResultDto(false, outcome.reason)
        }
    }

    /**
     * 对应桥方法 `plugin.auth`。
     *
     * 登录是多轮状态机，服务层只对 `invoker.login` 做一次调用并把结果翻译成
     * `state`，不在宿主里保存表单状态——前端拿返回值渲染即可。
     */
    suspend fun auth(pluginId: String, intent: String, values: Map<String, String>): LoginUiDto {
        val inv = invoker
            ?: return LoginUiDto(pluginId, pluginId, FAILED, error = "插件能力未装配")
        val displayName = installedSnapshot.firstOrNull { it.pluginId == pluginId }?.displayName ?: pluginId

        if (intent == INTENT_LOGOUT) {
            runCatching { inv.logout(pluginId) }
            return LoginUiDto(pluginId, displayName, CLOSED, message = "已退出 $displayName")
        }

        val loginIntent = when (intent) {
            INTENT_OPEN -> LoginIntent.OPEN
            INTENT_RESTART -> LoginIntent.RESTART
            INTENT_ABANDON -> LoginIntent.ABANDON
            else -> LoginIntent.SUBMIT
        }
        val result = runCatching { inv.login(pluginId, values, LoginOptions(loginIntent)) }
            .getOrElse { LoginResult.Failure(it.message ?: "登录时出错") }

        return when (result) {
            is LoginResult.NeedInput -> LoginUiDto(
                pluginId = pluginId,
                displayName = displayName,
                state = NEED_INPUT,
                prompt = result.prompt,
                fields = result.fields.map {
                    LoginFieldDto(it.name, it.displayName, it.secret, it.hint)
                },
                captchaImage = result.captchaImage,
                // 表单里没有账号字段 = 已过第一轮（验证码/二次验证），必须留一条回账号密码的路
                canRestart = !result.fields.any { it.name == "account" },
            )

            is LoginResult.Success -> LoginUiDto(
                pluginId, displayName, SUCCESS, message = "$displayName 登录成功",
            )

            is LoginResult.Failure -> LoginUiDto(
                pluginId = pluginId,
                displayName = displayName,
                state = FAILED,
                // 表单已打开时前端把 error 填进表单；没有表单时用 message 弹提示
                error = result.message,
                message = if (intent == INTENT_ABANDON) {
                    "$displayName 放弃登录时出错：${result.message}"
                } else {
                    "$displayName 登录失败：${result.message}"
                },
            )
        }
    }

    /**
     * 对应桥方法 `plugin.detail`（M5c-2）。
     *
     * 插件不存在时 `info=null`，前端据此回列表并提示，而不是白屏。
     * 未信任的插件不调用 `detailUi`：详情页也一样，不让未受信代码跑起来。
     */
    suspend fun detail(pluginId: String): PluginDetailDto {
        val summary = installedSnapshot.firstOrNull { it.pluginId == pluginId }
            ?: runCatching { host.refresh() }.getOrDefault(emptyList())
                .firstOrNull { it.pluginId == pluginId }
            ?: return PluginDetailDto(info = null, root = null)
        val root = if (summary.trusted) {
            // detailUi 可能带网络请求（例如直连本机服务），没有上限就会让详情页一直转圈
            invoker?.let {
                withTimeoutOrNull(DETAIL_TIMEOUT_MS) {
                    runCatching { it.detailUi(pluginId) }.getOrNull()
                }
            }
        } else {
            null
        }
        return PluginDetailDto(info = summary.toRow(), root = root)
    }

    /** 对应桥方法 `plugin.detail.raw`（M5c-2）：只读宿主已存数据，不触发采集 */
    suspend fun raw(pluginId: String, from: String?, to: String): PluginRawDto {
        val store = detailStore ?: return PluginRawDto()
        val page = runCatching { store.rawRecords(pluginId, from, to) }
            .getOrElse { return PluginRawDto() }
        return PluginRawDto(
            groups = page.groups.map { group ->
                PluginRawGroupDto(
                    metricKey = group.metricKey,
                    displayName = group.displayName,
                    unit = group.unit,
                    records = group.records.map { RawRecordDto(it.timestamp, it.value, it.detail) },
                )
            },
            availableFrom = page.available?.first,
            availableTo = page.available?.second,
        )
    }

    private suspend fun PluginSummary.toRow(): PluginRowDto {
        // 未信任时不去碰插件：读健康度/登录态都会让未受信代码跑起来
        val health = if (trusted) {
            invoker?.let {
                // 与登录态同样设上限：health() 里可能带网络请求，不能让它拖住整页
                withTimeoutOrNull(HEALTH_TIMEOUT_MS) {
                    runCatching { it.health(pluginId) }.getOrNull()
                }
            }
        } else {
            null
        }
        val healthy = when (health) {
            null -> null
            is PluginHealth.Healthy -> true
            else -> false
        }
        val healthMessage = when (health) {
            is PluginHealth.Degraded -> health.message
            is PluginHealth.Broken -> health.message
            else -> ""
        }

        val asked = needsLogin && trusted && invoker != null
        // 外层 null = 超时；内层 null = 问了但没结论。两者都按「待确认」处理
        val authQuery = if (asked) {
            withTimeoutOrNull(AUTH_STATE_TIMEOUT_MS) {
                runCatching { invoker?.authState(pluginId) }.getOrNull()
            }
        } else {
            null
        }
        val auth = authQuery
        val loggedOut = auth is AuthState.LoggedOut || auth is AuthState.Expired

        return PluginRowDto(
            pluginId = pluginId,
            displayName = displayName,
            packageName = packageName,
            versionName = versionName,
            archiveName = archiveName,
            metricCount = metricCount,
            trusted = trusted,
            healthy = healthy,
            healthMessage = healthMessage,
            signatureHashes = signatureHashes,
            needsLogin = needsLogin,
            loginText = authText(auth),
            // 超时也要给登录入口：否则用户只剩「待确认」，既不登录也无重试入口
            needsLoginAction = needsLogin && trusted && (loggedOut || authQuery == null),
            authStateUnknown = asked && authQuery == null,
            logo = logo,
            surfaceAvailable = surfaceAvailable,
        )
    }

    private fun authText(auth: AuthState?): String = when (auth) {
        null -> ""
        is AuthState.LoggedIn -> auth.accountName?.let { "已登录：$it" } ?: "已登录"
        is AuthState.Expired -> auth.message ?: "登录已过期"
        AuthState.LoggedOut -> "未登录"
    }

    companion object {
        /** 单行「读登录态」的等待上限，与 Compose 列表页一致 */
        private const val AUTH_STATE_TIMEOUT_MS = 800L

        /** 单行「读健康度」的等待上限：health() 也可能发网络请求 */
        private const val HEALTH_TIMEOUT_MS = 1_200L

        /** 详情页首次出内容的上限；超时先出信息与空内容，用户可重试 */
        private const val DETAIL_TIMEOUT_MS = 6_000L

        const val INSTALLED = "INSTALLED"
        const val CONFLICT = "CONFLICT"
        const val FAILED = "FAILED"
        const val CANCELLED = "CANCELLED"

        const val NEED_INPUT = "NEED_INPUT"
        const val SUCCESS = "SUCCESS"
        const val CLOSED = "CLOSED"

        const val INTENT_OPEN = "OPEN"
        const val INTENT_RESTART = "RESTART"
        const val INTENT_ABANDON = "ABANDON"
        const val INTENT_LOGOUT = "LOGOUT"
    }
}

/** 列表页一行：已装插件 + 宿主补出的健康度与登录态 */
@Serializable
data class PluginRowDto(
    val pluginId: String,
    val displayName: String,
    val packageName: String,
    val versionName: String,
    val archiveName: String,
    val metricCount: Int,
    val trusted: Boolean,
    /** null 表示还没采集过，不是「正常」也不是「异常」 */
    val healthy: Boolean?,
    val healthMessage: String,
    val signatureHashes: List<String>,
    val needsLogin: Boolean,
    val loginText: String,
    val needsLoginAction: Boolean,
    /** 这次没问出登录态（超时/运行时未就绪），界面显示「待确认」 */
    val authStateUnknown: Boolean,
    /** manifest `logo` 的 data URI；未声明或读取失败为 null */
    val logo: String? = null,
    /** 是否声明了沉浸式页面能力；列表据此显示显示器图标 */
    val surfaceAvailable: Boolean = false,
)

/** `plugin.page` 的返回结构 */
@Serializable
data class PluginPageDto(
    /** 本机跑不了 JS 插件；true 时前端只显示说明，不画安装入口 */
    val engineUnavailable: Boolean,
    val installed: List<PluginRowDto> = emptyList(),
    val pending: List<PendingPlugin> = emptyList(),
    val broken: List<PendingPlugin> = emptyList(),
)

/** `plugin.install` 的结果；kind 取 INSTALLED / CONFLICT / FAILED / CANCELLED */
@Serializable
data class PluginInstallResultDto(
    val kind: String,
    val packageName: String? = null,
    val versionName: String? = null,
    val existingVersionName: String? = null,
    val message: String? = null,
)

/** 登录表单的一个字段 */
@Serializable
data class LoginFieldDto(
    val name: String,
    val displayName: String,
    val secret: Boolean,
    val hint: String,
)

/** `plugin.auth` 的结果；state 取 NEED_INPUT / SUCCESS / FAILED / CLOSED */
@Serializable
data class LoginUiDto(
    val pluginId: String,
    val displayName: String,
    val state: String,
    val prompt: String = "",
    val fields: List<LoginFieldDto> = emptyList(),
    val captchaImage: String? = null,
    val error: String? = null,
    /** 停在验证码/二次验证时，允许「重新输入账号」 */
    val canRestart: Boolean = false,
    val message: String? = null,
)

/** 详情页信息块与列表行同构，复用同一份映射，避免两处字段漂移 */
typealias PluginDetailInfoDto = PluginRowDto

/**
 * `plugin.detail` 的服务层返回。
 *
 * [root] 是插件节点树，节点类型没有 `@Serializable`，所以这里不序列化，
 * 由桥层用 `PluginNodeJson` 手工转成 JSON。
 */
data class PluginDetailDto(
    /** 插件已不在盘上时为 null，前端据此回列表 */
    val info: PluginDetailInfoDto?,
    val root: PluginNode?,
)

/** 一条原始记录 */
@Serializable
data class RawRecordDto(
    val timestamp: Long,
    val value: Double,
    val detail: String,
)

/** 一个指标的原始记录组 */
@Serializable
data class PluginRawGroupDto(
    val metricKey: String,
    val displayName: String,
    val unit: String,
    val records: List<RawRecordDto> = emptyList(),
)

/** `plugin.detail.raw` 的返回；available 为空表示该插件从没上报过数据 */
@Serializable
data class PluginRawDto(
    val groups: List<PluginRawGroupDto> = emptyList(),
    val availableFrom: String? = null,
    val availableTo: String? = null,
)
