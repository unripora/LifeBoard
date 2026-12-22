package com.lifeboard.shared.plugin.js

import com.lifeboard.plugin.api.PluginContext
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.plugin.json.PluginJson
import com.lifeboard.shared.plugin.json.PluginJsonObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * 任务注册表的写接口。
 *
 * 桌面由 Rust 直接驱动；Android 的插件运行在 Kotlin，因此驱动放在 Kotlin，
 * 再通过这条接口把任务登记进 Rust `background`（Web 任务环统一读它）。
 * 实现方不可用时应抛异常，让 `ctx.task.run` 如实失败。
 */
interface PluginTaskBridge {
    /**
     * 登记任务并返回 id。
     *
     * [pluginId] 用来让宿主知道「这个任务属于哪个插件」：任务运行期间
     * 卸载/停用/覆盖安装必须被拒绝，否则正在跑的 `taskStep` 会被直接抽掉。
     */
    fun start(title: String, detail: String, pluginId: String = ""): Long
    fun progress(id: Long, detail: String)
    fun finish(id: Long, detail: String?, error: String?)
    fun cancelled(id: Long): Boolean
}

/** `ctx.task.run` 解析后的选项。 */
data class PluginTaskRunOptions(
    val kind: String,
    val title: String,
    val total: Long?,
    val unit: String,
    val cursor: String,
    val budgetMs: Long,
)

/** `ctx.task.status` 的返回快照。 */
data class PluginTaskSnapshot(
    val id: Long,
    val running: Boolean,
    val done: Long,
    val total: Long?,
    val message: String?,
    val failed: Boolean,
    val cancelled: Boolean,
)

/**
 * Android 侧的宿主驱动任务。
 *
 * 循环在 IO 线程上调用插件导出的 `taskStep`，每个批次结束后让出 80ms；
 * 取消通过轮询 Rust 任务表的标志实现，只在批次边界生效。
 *
 * 一个实例同时只允许 1 个运行中任务；`ctx.task.run` 在插件单线程上调用，
 * 因此这里的检查天然串行（仍加锁，避免测试或多入口并发）。
 */
class PluginTaskRuntime(
    private val bridge: PluginTaskBridge,
    private val pluginId: String = "",
    /** 任务开始前准备任务专用运行时；抛异常会让本次任务失败。 */
    private val onTaskStart: () -> Unit = {},
    /** 任务结束（完成/失败/取消）时回收任务专用运行时，必须幂等。 */
    private val onTaskEnd: () -> Unit = {},
    private val invokeStep: suspend (PluginContext, String) -> String?,
) {
    private val gate = Any()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val current = AtomicLong(0)
    private val snapshots = ConcurrentHashMap<Long, PluginTaskSnapshot>()

    fun start(context: PluginContext, options: PluginTaskRunOptions): Long {
        synchronized(gate) {
            if (current.get() != 0L) {
                throw IllegalStateException("该实例已有任务运行中")
            }
            val id = bridge.start(options.title, "准备中", pluginId)
            current.set(id)
            snapshots[id] = PluginTaskSnapshot(id, true, 0, options.total, null, false, false)
            scope.launch { run(context, id, options) }
            return id
        }
    }

    fun snapshot(id: Long): PluginTaskSnapshot? = snapshots[id]

    /** 插件停用/卸载时调用：取消协程并尽力结束任务，避免任务环永远「运行中」。 */
    fun shutdown() {
        scope.cancel()
        snapshots.forEach { (id, snapshot) ->
            if (!snapshot.running) return@forEach
            runCatching { bridge.finish(id, "插件已停止", "任务被中断") }
            snapshots[id] = snapshot.copy(running = false, message = "插件已停止")
        }
    }

    private suspend fun run(
        context: PluginContext,
        id: Long,
        options: PluginTaskRunOptions,
    ) {
        var cursor = options.cursor
        var done = 0L
        try {
            onTaskStart()
            repeat(MAX_STEPS) {
                if (bridge.cancelled(id)) {
                    finish(id, done, options, "已取消（$done）", null, cancelled = true)
                    return
                }
                val raw = invokeStep(context, requestJson(id, options, cursor, done))
                if (raw == null) {
                    fail(id, done, options, "插件未实现 taskStep 或执行失败")
                    return
                }
                val parsed = runCatching { PluginJsonObject(raw) }.getOrElse {
                    fail(id, done, options, "taskStep 返回的不是 JSON 对象：${it.message}")
                    return
                }
                if (parsed.has("cursor")) cursor = parsed.optString("cursor", cursor)
                if (parsed.has("done")) done = parsed.optLong("done", done)
                val message = parsed.optString("message", "")
                val detail = progressText(done, options, message)
                runCatching { bridge.progress(id, detail) }
                snapshots[id] = PluginTaskSnapshot(
                    id = id,
                    running = true,
                    done = done,
                    total = options.total,
                    message = message.ifBlank { null },
                    failed = false,
                    cancelled = false,
                )
                if (parsed.optBoolean("failed", false)) {
                    fail(id, done, options, message.ifBlank { "任务执行失败" })
                    return
                }
                if (parsed.optBoolean("finished", false)) {
                    finish(id, done, options, detail, null, cancelled = false)
                    return
                }
                delay(YIELD_INTERVAL_MS)
            }
            fail(id, done, options, "任务批次超过上限")
        } catch (e: CancellationException) {
            runCatching { finish(id, done, options, "已取消（$done）", null, cancelled = true) }
            throw e
        } catch (t: Throwable) {
            fail(id, done, options, t.message ?: "任务执行失败")
        } finally {
            runCatching { onTaskEnd() }.onFailure {
                AppLogger.warn("回收插件任务运行时失败：${it.message.orEmpty()}")
            }
            current.compareAndSet(id, 0L)
        }
    }

    private fun fail(id: Long, done: Long, options: PluginTaskRunOptions, message: String) {
        finish(id, done, options, "失败：$message", message, cancelled = false, failed = true)
    }

    private fun finish(
        id: Long,
        done: Long,
        options: PluginTaskRunOptions,
        detail: String,
        error: String?,
        cancelled: Boolean,
        failed: Boolean = false,
    ) {
        runCatching { bridge.finish(id, detail, error) }
        snapshots[id] = PluginTaskSnapshot(
            id = id,
            running = false,
            done = done,
            total = options.total,
            message = error ?: detail,
            failed = failed,
            cancelled = cancelled,
        )
    }

    private fun requestJson(
        id: Long,
        options: PluginTaskRunOptions,
        cursor: String,
        done: Long,
    ): String {
        val total = options.total?.toString() ?: "null"
        return buildString {
            append("{\"taskId\":").append(id)
            append(",\"kind\":").append(PluginJson.quote(options.kind))
            append(",\"cursor\":").append(PluginJson.quote(cursor))
            append(",\"done\":").append(done)
            append(",\"total\":").append(total)
            append(",\"budgetMs\":").append(options.budgetMs)
            append('}')
        }
    }

    private fun progressText(done: Long, options: PluginTaskRunOptions, message: String): String {
        val base = if (options.total != null) {
            "已处理 $done / ${options.total}${options.unit}"
        } else {
            "已处理 $done${options.unit}"
        }
        return if (message.isBlank()) base else "$base · $message"
    }

    private companion object {
        /** 与桌面 Rust 驱动一致：批次之间让出 80ms，给详情页/列表插队 */
        const val YIELD_INTERVAL_MS = 80L

        /** 防御性上限：插件既不完成也不失败时避免无限循环 */
        const val MAX_STEPS = 100_000
    }
}
