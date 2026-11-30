package com.lifeboard.desktop.core

import com.lifeboard.desktop.DesktopApplicationAssembly
import com.lifeboard.desktop.DesktopPlatformDependencies
import com.lifeboard.shared.bridge.ApplicationBridge
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.io.FileDescriptor
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.PrintStream
import java.util.concurrent.CountDownLatch
import kotlin.system.exitProcess

/**
 * Kotlin 无头核心入口（Phase 2.3）。
 *
 * ## 标准流处理顺序不能变
 *
 * 1. **最先**把原始 stdout 交给 [ProtocolWriter]；
 * 2. 再把 `System.out` 重定向到 stderr，吸收业务里的 `println`；
 * 3. 之后才初始化任何依赖。
 *
 * 反过来先初始化，任何一句普通日志都会写进协议通道，壳侧看到的就是坏行。
 * 注意 Java 层重定向不覆盖 native fd：QuickJS/JNA 的 C 层输出需另行核验。
 *
 * ## 就绪语义
 *
 * 读线程与事件 collector 在 bootstrap **之前**启动：初始化阶段也可能需要
 * 弹文件框或发通知。业务请求在 `core.ready` 之前排队，之后放行。
 */
fun main() {
    // 1. 保存原始 stdout 给协议写端，之后所有普通输出去 stderr
    val protocolWriter = ProtocolWriter(FileOutputStream(FileDescriptor.out))
    val stderr = PrintStream(FileOutputStream(FileDescriptor.err), true, "UTF-8")
    System.setOut(stderr)

    val generation = resolveGeneration()

    // 2. 读线程与壳能力先就位
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    val stopLatch = CountDownLatch(1)
    var bridge: ApplicationBridge? = null
    var capabilities: ShellRpcCapabilities? = null

    val server = CoreServer(
        reader = LineReader(FileInputStream(FileDescriptor.`in`)),
        writer = protocolWriter,
        handler = CoreRequestHandler { method, params ->
            val active = bridge
                ?: return@CoreRequestHandler errorEnvelope("CORE_NOT_READY", "核心尚未完成初始化")
            active.handle(method, params)
        },
        generation = generation,
        scope = scope,
        onNotificationClick = { payload -> capabilities?.deliverClick(payload) },
        onStopped = { stopLatch.countDown() },
    )

    val shellCapabilities = ShellRpcCapabilities(server)
    capabilities = shellCapabilities
    DesktopPlatformDependencies.installShell(shellCapabilities)
    server.start()

    // 3. 装配业务核心与事件通道
    try {
        val deps = DesktopPlatformDependencies.create()
        val core = DesktopApplicationAssembly.build(deps)
        bridge = core.bridge

        // 事件总线没有 replay：collector 必须在 bootstrap 前订阅
        scope.launch {
            core.bridge.eventBus.events.collect { event -> server.emitEvent(event.event, event.payload) }
        }

        val bootstrap = runCatching { runBlocking { DesktopPlatformDependencies.bootstrap() } }
        bootstrap.exceptionOrNull()?.let {
            System.err.println("[LifeBoard] 核心初始化失败：${it.message}")
            it.printStackTrace(System.err)
        }
        server.markReady()

        // 4. 等壳发 shutdown 或 stdin 结束
        stopLatch.await()

        runCatching { core.proxy.stop() }
    } catch (t: Throwable) {
        System.err.println("[LifeBoard] 核心启动失败：${t.message}")
        t.printStackTrace(System.err)
        runCatching { server.stop() }
    } finally {
        // 5. 显式释放：调度、协程、插件运行时、数据库（Phase 2.6）
        runCatching { DesktopPlatformDependencies.shutdown() }
        runCatching { protocolWriter.close() }
    }

    exitProcess(0)
}

/** 进程代次由壳传入：每次重启更换，迟到响应不会完成新进程的请求 */
private fun resolveGeneration(): String =
    System.getProperty("lifeboard.core.generation")
        ?: System.getenv("LIFEBOARD_CORE_GENERATION")
        ?: "0"

private fun errorEnvelope(code: String, message: String): String = buildJsonObject {
    put("ok", false)
    putJsonObject("error") {
        put("code", code)
        put("message", message)
    }
}.toString()
