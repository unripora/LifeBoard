package com.lifeboard.shared.service

import com.lifeboard.shared.platform.IpcDebugBackend
import com.lifeboard.shared.platform.RulesBackend
import com.lifeboard.shared.repository.RuleStore
import com.lifeboard.shared.rules.CaptureRuleMatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import java.time.LocalDateTime

/**
 * 诊断类页面的服务（1.2）：通知源调试与 IPC 自检。
 *
 * 两者都是「排查工具」而不是业务主流程：通知源调试读原始流水并做规则匹配测试，
 * IPC 自检验证写入通道。放在同一个服务里是因为它们共享同一批依赖与同一类页面
 * 生命周期，拆成两个服务只会多一层空壳。
 *
 * ## 降级
 *
 * 依赖都可空：[ruleStore] 缺失时流水为空、清理返回 false；[rulesBackend] 缺失时
 * 授权状态为 false；[ipc] 缺失或 `available=false` 时自检明确返回不可用，
 * 前端据此显示「当前平台没有」。
 */
class DiagnosticsService(
    private val ruleStore: RuleStore? = null,
    private val rulesBackend: RulesBackend? = null,
    private val ipc: IpcDebugBackend? = null,
) {

    /** 对应桥方法 `notice.debug.page`：授权状态 + 最近流水 */
    suspend fun noticePage(limit: Int): NoticeDebugPageDto = withContext(Dispatchers.Default) {
        val listener = runCatching { rulesBackend?.isNotificationListenerEnabled() }
            .getOrNull() == true
        val capture = runCatching { rulesBackend?.isCaptureServiceEnabled() }
            .getOrNull() == true
        val raws = runCatching {
            ruleStore?.observeRecentRawNotifications(limit.coerceIn(1, MAX_RAW_LIMIT))?.first()
        }.getOrNull().orEmpty()

        NoticeDebugPageDto(
            listenerEnabled = listener,
            accessibilityEnabled = capture,
            raws = raws.map {
                NoticeRawDto(
                    packageName = it.packageName,
                    title = it.title,
                    text = it.text,
                    matchedSources = it.matchedSources,
                    postedAt = it.postedAt,
                )
            },
        )
    }

    /** 对应桥方法 `notice.raw.clear`：只清校准数据，不动今日计数 */
    suspend fun noticeClearRaws(): Boolean {
        val store = ruleStore ?: return false
        return runCatching {
            store.clearRawNotifications()
            true
        }.getOrDefault(false)
    }

    /**
     * 对应桥方法 `notice.match.test`：用给定文本跑一遍该应用的启用规则，不写库。
     *
     * 判定复用 [CaptureRuleMatcher]，与通知通道、无障碍通道完全一致；
     * 在这里另写一套匹配会让「测试命中、实际不计数」。
     */
    suspend fun noticeTestMatch(packageName: String, content: String): NoticeMatchResultDto {
        val store = ruleStore
            ?: return NoticeMatchResultDto(packageName, content, emptyList(), "规则存储未装配")
        if (packageName.isBlank()) {
            return NoticeMatchResultDto(packageName, content, emptyList(), "先选择要测试的应用")
        }
        val rules = runCatching { store.getEnabledRulesByPackage(packageName) }
            .getOrNull().orEmpty()
        if (rules.isEmpty()) {
            return NoticeMatchResultDto(packageName, content, emptyList(), "该应用还没有启用的规则")
        }
        val hits = CaptureRuleMatcher.match(rules, content, LocalDateTime.now())
        val message = if (hits.isEmpty()) {
            "没有命中：检查关键词、否定词或时段是否拦住了"
        } else {
            "命中 ${hits.size} 条规则"
        }
        return NoticeMatchResultDto(
            packageName = packageName,
            content = content,
            matchedSources = hits.map { it.rule.sourceName },
            message = message,
        )
    }

    /**
     * 对应桥方法 `app.ipc.debug`。
     *
     * `action` 取 `status` / `write` / `queue`；每次动作后都回一份最新状态行，
     * 前端不需要再发一次请求。动作失败不是异常：把原因放进 lines 里照实展示。
     */
    suspend fun ipcDebug(action: String): IpcDebugDto {
        val backend = ipc?.takeIf { it.available } ?: return IpcDebugDto(false, emptyList())
        val failure = runCatching {
            when (action) {
                ACTION_WRITE -> backend.writeAndRead()
                ACTION_QUEUE -> backend.queueAndFlush()
                else -> Unit
            }
        }.exceptionOrNull()
        val lines = runCatching { backend.status() }.getOrDefault(emptyList())
        val message = failure?.let { "操作失败：${it.message ?: "未知错误"}" }
        return IpcDebugDto(
            available = true,
            lines = if (message != null) lines + message else lines,
        )
    }

    private companion object {
        /** 与前端 30 条的展示上限一致；上限防止一次拉全表 */
        const val MAX_RAW_LIMIT = 200

        const val ACTION_WRITE = "write"
        const val ACTION_QUEUE = "queue"
    }
}
