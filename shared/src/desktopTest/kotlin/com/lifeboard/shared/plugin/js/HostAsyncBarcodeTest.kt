package com.lifeboard.shared.plugin.js

import com.lifeboard.jsengine.HostFunctionDispatcher
import com.lifeboard.jsengine.JsRuntime
import com.lifeboard.jsengine.PendingResultException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * 扫码这类「等外部事件」的宿主函数必须走异步 Promise。
 *
 * 回归点：早先 `ctx.barcode.scan` 用 `runBlocking` 同步等相机，用户对焦超过
 * 3 秒的同步预算就会被判成死循环，整次 `onAction` 结果被丢弃——扫到了也不入库。
 * 这里用一条「很慢才返回」的假扫码守住语义：宿主函数必须**立刻**返回
 * `<pending:token>`，结果稍后由运行时落地。
 */
class HostAsyncBarcodeTest {

    @Test
    fun scanReturnsPendingTokenWithoutBlocking() {
        val runtime = JsPluginRuntime.create("barcode.async")
        val scannerStarted = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        try {
            val result = runtime.start(
                modules = mapOf(
                    "main.js" to """
                        export async function scanOnce() {
                            return await ctx.barcode.scan(false);
                        }
                    """.trimIndent(),
                ),
                entry = "main.js",
            ) { rt: JsRuntime ->
                val bridge = JsPluginContextBridge(
                    contextProvider = { error("本用例不访问插件上下文") },
                    pluginIdProvider = { "barcode.async" },
                    barcodeProvider = {
                        scannerStarted.countDown()
                        // 模拟用户迟迟不对准条码：远超 3 秒同步预算
                        release.await()
                        "9787111111111"
                    },
                    hostAsyncRunner = { block -> runtime.hostAsync(block) { it } },
                )
                CompositeHostDispatcher(listOf(bridge.functionNames() to bridge))
            }
            if (result.isFailure) fail("运行时启动失败：${result.exceptionOrNull()?.message}")

            val startedAt = System.nanoTime()
            val thrown = runCatching {
                runtime.runOnRuntimeWithBudget { rt ->
                    rt.callFunction("main.js", "scanOnce", "[]", "scan#1")
                }
            }.exceptionOrNull()
            val elapsedMs = (System.nanoTime() - startedAt) / 1_000_000

            // 扫码还没返回时，调用必须已经让出专用线程（挂起 Promise），
            // 而不是把线程占住等用户
            assertTrue(
                thrown is PendingResultException,
                "扫码应挂起为 Promise，实际：${thrown?.message}",
            )
            assertTrue(elapsedMs < 1_000, "扫码不应同步阻塞，实际 ${elapsedMs}ms")
            assertTrue(scannerStarted.await(2, java.util.concurrent.TimeUnit.SECONDS))

            // 先放行假扫码（它会在线程池里自己返回），再轮询直到结果落地
            release.countDown()
            val value = awaitScanResult(runtime)
            assertEquals("9787111111111", value)
        } finally {
            release.countDown()
            runtime.close()
        }
    }

    /** 轮询直到扫码 Promise 落地；预算远小于 60 秒无活动上限即可 */
    private fun awaitScanResult(runtime: JsPluginRuntime): String {
        val deadline = System.currentTimeMillis() + 5_000
        while (System.currentTimeMillis() < deadline) {
            val outcome = runCatching {
                runtime.runOnRuntimeWithBudget { rt ->
                    rt.callFunction("main.js", "scanOnce", "[]", "scan#1")
                }
            }
            outcome.getOrNull()?.let { raw ->
                // 结果以 JSON 文本形态返回，去掉引号
                return raw.trim().removeSurrounding("\"")
            }
            val error = outcome.exceptionOrNull()
            if (error !is PendingResultException) {
                fail("等待扫码结果失败：${error?.message}")
            }
            Thread.sleep(50)
        }
        fail("扫码结果在 5 秒内未落地")
    }
}
