package com.lifeboard.app.rust

import android.content.Context
import com.lifeboard.server.notice.ScreenCaptureAccessibilityService
import com.lifeboard.server.remind.RemindScheduler
import com.lifeboard.shared.bridge.BridgeContract
import com.lifeboard.shared.bridge.BridgeJson
import com.lifeboard.shared.log.AppLogger
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.longOrNull

/**
 * Rust 核心写入业务数据后，Android 侧必须跟着动的平台状态。
 *
 * ## 为什么在壳层做
 *
 * Rust 核心只认数据库：任务改了它不会碰 `AlarmManager`，规则改了它也碰不到
 * 无障碍服务的规则缓存。这两件事都是 Android 平台副作用，Kotlin 桥原本在
 * `TaskRepository` / `RulesService` 里顺手做了；切到 Rust 后那条链路不再经过，
 * 于是表现为「新任务没有提醒」「改了规则读屏仍按旧规则走」。
 *
 * 放在壳层（组合根）而不是给 Rust 加 FFI 回调的理由：联动只需知道「哪个方法写成功了」，
 * 不需要把平台对象搬进核心；这样也不用为两个业务域各加一套跨语言回调并重生成绑定。
 *
 * ## 与 Kotlin 路径的关系
 *
 * 只对 Rust 分支调用。Kotlin 分支内部已经调过同一套联动，再调一次会造成重复重排。
 * 重排本身幂等，但没必要白跑。
 */
object RustPlatformSync {

    /** 会改变「任务集合或任务时段」的方法：保存、启停、删除 */
    private val TASK_MUTATIONS = setOf(
        BridgeContract.PANEL_TASK_SAVE,
        BridgeContract.PANEL_TASK_ENABLED,
        BridgeContract.PANEL_TASK_DELETE,
    )

    /** 会改变采集规则的方法：保存、启停、删除 */
    private val RULE_MUTATIONS = setOf(
        BridgeContract.RULES_SAVE,
        BridgeContract.RULES_TOGGLE,
        BridgeContract.RULES_DELETE,
    )

    /** 会改变「任务编排定义」的方法：保存、启停、删除 */
    private val WORKFLOW_MUTATIONS = setOf(
        "workflow.save",
        "workflow.enabled",
        "workflow.delete",
    )

    /**
     * 桥调用完成后按方法名补平台联动。失败只记日志，不影响已经成功的写入回包。
     *
     * 必须在 IO 线程调用：[RemindScheduler.rescheduleAll] 内部 `runBlocking` 查库。
     */
    fun afterMutation(
        context: Context,
        method: String,
        paramsJson: String?,
        response: String,
    ) {
        val isTask = method in TASK_MUTATIONS
        val isRule = method in RULE_MUTATIONS
        val isWorkflow = method in WORKFLOW_MUTATIONS
        if (!isTask && !isRule && !isWorkflow) return
        // 只有写入真的成功才动闹钟与规则缓存：失败时数据库没变，重排只会白跑
        if (!isOk(response)) return

        val app = context.applicationContext
        runCatching {
            if (isWorkflow) {
                // 编排任务增删改后重算下一次闹钟；删除时也要把旧闹钟取消
                kotlinx.coroutines.runBlocking {
                    com.lifeboard.server.workflow.AndroidWorkflowScheduler(app).rescheduleAll()
                }
                return
            }
            if (isRule) {
                // 规则可能新增/停用了应用，无障碍与通知通道的包过滤缓存都必须重建
                com.lifeboard.server.notice.CaptureRuleCache.invalidate()
                ScreenCaptureAccessibilityService.notifyRulesChanged()
                // 任务的生效时段可能来自关联规则，规则变了提醒也要跟着重排
                RemindScheduler.rescheduleAll(app)
                return
            }
            if (method == BridgeContract.PANEL_TASK_DELETE) {
                // 删除后这条任务不应该再有任何闹钟；取不到 id 时退回整轮重排
                val taskId = taskIdOf(paramsJson)
                if (taskId == null) {
                    RemindScheduler.rescheduleAll(app)
                } else {
                    RemindScheduler.cancelTask(app, taskId)
                }
                return
            }
            RemindScheduler.rescheduleAll(app)
        }.onFailure {
            AppLogger.error("Rust 核心写入后同步 Android 平台状态失败：$method", it)
        }
    }

    /** 桥信封形如 `{"ok":true,"result":...}`；解析不出就当作失败，不去猜 */
    private fun isOk(response: String): Boolean {
        val root = runCatching { BridgeJson.parseToJsonElement(response) }.getOrNull()
            as? JsonObject ?: return false
        val ok = root["ok"] as? JsonPrimitive ?: return false
        return runCatching { ok.booleanOrNull == true }.getOrDefault(false)
    }

    /** `panel.task.delete` 的入参固定是 `{"taskId":N}` */
    private fun taskIdOf(paramsJson: String?): Long? {
        val raw = paramsJson?.takeIf { it.isNotBlank() } ?: return null
        val root = runCatching { BridgeJson.parseToJsonElement(raw) }.getOrNull()
            as? JsonObject ?: return null
        return (root["taskId"] as? JsonPrimitive)?.longOrNull
    }
}
