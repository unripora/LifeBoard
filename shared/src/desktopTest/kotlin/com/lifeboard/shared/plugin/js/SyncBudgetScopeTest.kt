package com.lifeboard.shared.plugin.js

import com.lifeboard.jsengine.HostFunctionDispatcher
import com.lifeboard.jsengine.JsRuntime
import com.lifeboard.jsengine.PendingResultException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.fail

/**
 * 同步预算的判定口径回归。
 *
 * 早先预算从「提交」开始限总时长，于是两类正常情况都被当成死循环掐断：
 * - 上一个调用还没跑完，本次调用在专用线程队列里排队
 * - 插件在等宿主异步结果（HTTP/WS）
 *
 * 现场症状是小米健康详情页整棵树加载不出来（`detailUi` 被中断），
 * 同步按钮也随之消失。这两条路径必须各有一条测试守住。
 */
class SyncBudgetScopeTest {

    @Test
    fun queuedCallIsNotKilledWhileAnotherCallRuns() {
        val runtime = JsPluginRuntime.create("budget.queue")
        val pool = Executors.newSingleThreadExecutor()
        try {
            startPlain(runtime)
            // 先占住专用线程 1.5 秒（超过 1 秒预算）
            val blocker = pool.submit {
                runtime.runOnRuntime { Thread.sleep(1_500) }
            }
            Thread.sleep(100)
            val startedAt = System.nanoTime()
            val value = runtime.runOnRuntimeWithBudget { 42 }
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt)
            assertEquals(42, value, "排队等待不该被预算掐断")
            // 排队期间不应计入预算：总耗时大于预算，但预算从真正执行时才算
            assertEquals(true, elapsedMs > 1_000, "这条用例本身要覆盖排队，实际 ${elapsedMs}ms")
            blocker.get(10, TimeUnit.SECONDS)
        } finally {
            pool.shutdownNow()
            runtime.close()
        }
    }

    @Test
    fun waitingOnHostIoIsPendingNotBudgetKill() {
        val runtime = JsPluginRuntime.create("budget.host")
        try {
            startWithSlowBridge(runtime)
            // JS 在 await 宿主时，callFunction 抛 PendingResultException 让上层让出线程重试。
            // 这条路径**不属于**同步超限：预算绝不能把它判成死循环，
            // 否则每次等 HTTP 都会被掐断（小米健康详情页就是这样整棵树加载不出来的）。
            try {
                runtime.runOnRuntimeWithBudget { rt ->
                    rt.callFunction("main.js", "go", "[]", "budget#go")
                }
                fail("应当抛出 PendingResultException 表示仍在等宿主")
            } catch (e: PendingResultException) {
                // 预期：交给上层 delay 重试
            } catch (e: JsSyncBudgetExceededException) {
                fail("等宿主 I/O 不该被判定为同步超限：${e.message}")
            }
        } finally {
            runtime.close()
        }
    }

    private fun startPlain(runtime: JsPluginRuntime) {
        val result = runtime.start(
            modules = mapOf("main.js" to "export function ping() { return 1 }"),
            entry = "main.js",
        ) { CompositeHostDispatcher(emptyList()) }
        if (result.isFailure) fail("运行时启动失败：${result.exceptionOrNull()?.message}")
    }

    private fun startWithSlowBridge(runtime: JsPluginRuntime) {
        val result = runtime.start(
            modules = mapOf(
                "main.js" to """
                    export async function go() {
                        return await ctx.slow();
                    }
                """.trimIndent(),
            ),
            entry = "main.js",
        ) { _: JsRuntime ->
            CompositeHostDispatcher(
                listOf(
                    listOf("ctx.slow") to HostFunctionDispatcher { _, _ ->
                        HostFunctionDispatcher.pending(SLOW_TOKEN)
                    },
                ),
            )
        }
        if (result.isFailure) fail("运行时启动失败：${result.exceptionOrNull()?.message}")
    }

    private companion object {
        const val SLOW_TOKEN = "slow#1"
    }
}
