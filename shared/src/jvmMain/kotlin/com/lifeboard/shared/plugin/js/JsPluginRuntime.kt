package com.lifeboard.shared.plugin.js

import com.lifeboard.jsengine.HostFunctionDispatcher
import com.lifeboard.jsengine.JsRuntime
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay

/**
 * 一个 JS 插件的运行时宿主。
 *
 * ## 为什么必须有专用单线程
 *
 * QuickJS 的 `JSContext` **只能在创建它的线程上使用**。早期版本在
 * `Dispatchers.Default` 里调 `callFunction`，结果是所有调用静默失败——
 * native 层拿不到有效上下文，异常被兜底 catch 吞掉，看起来像「插件不工作」。
 *
 * 所以这里固定一个单线程调度器：运行时在它上面创建，之后**所有**对
 * `JsRuntime` 的调用都投到同一个线程执行。这同时顺带解决了并发问题：
 * 同一插件的多次调用天然按提交顺序串行。
 *
 * ## 生命周期
 *
 * [close] 会取消所有在途任务并释放 native 资源。插件卸载或撤销信任时必须调用，
 * 否则 QuickJS 的堆（默认上限 64MB）会一直占着。
 */
class JsPluginRuntime private constructor(
    val pluginId: String,
) : AutoCloseable {

    /** 专用单线程：运行时创建与所有调用都在这里。 */
    private val executor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "js-plugin-$pluginId").apply { isDaemon = true }
    }
    private val dispatcher = executor.asCoroutineDispatcher()

    /** 用 SupervisorJob：单次调用失败不应该让整个插件的调度器失效。 */
    private val scope = CoroutineScope(SupervisorJob() + dispatcher)

    /**
     * 宿主边车线程池。
     *
     * 给「等外部事件」的宿主操作（扫码等用户、权限弹窗）用：这类等待不能挂在
     * [dispatcher] 上，否则 QuickJS 的专用线程被占住，JS 调用、卸载、扫描全部排队。
     * 只做一次挂起点，拿到结果后由 [resolveAndDrain] 投回专用线程。
     */
    private val sidecar = Executors.newCachedThreadPool { r ->
        Thread(r, "js-plugin-$pluginId-sidecar").apply { isDaemon = true }
    }

    /** 边车线程池对应的协程调度器，见 [hostAsync] */
    private val sidecarScope = CoroutineScope(SupervisorJob() + sidecar.asCoroutineDispatcher())

    /** 运行时本身；只在 [dispatcher] 线程上访问。 */
    private var runtime: JsRuntime? = null

    @Volatile
    private var closed = false

    /**
     * 最近一次「插件实质推进」的时间戳。
     *
     * 推进的定义只有一种：某个挂起的 Promise 落了地（宿主回调完成）。
     * 它用来支撑「无活动超时」——见 [JsSourcePlugin] 的 invoke 循环。
     * 空转的 job queue 推进不算推进，否则任何调用都不会超时。
     */
    @Volatile
    private var lastActivityAt: Long = System.currentTimeMillis()

    /** 单段同步预算超限次数；连续超限用于停用插件 */
    private val syncBudgetExceeded = java.util.concurrent.atomic.AtomicInteger(0)

    /** 宿主异步 token 序号：保证同一插件内多次扫码不撞 token */
    private val hostAsyncSeq = AtomicLong(0)

    /**
     * 当前这次调用里「已经交给宿主、还没回结果」的异步 token。
     *
     * 用途只有一个：区分「插件在空转」与「插件在等宿主 I/O」。
     * 没有它时，预算只能按总时长算，于是一次正常的多次 HTTP 采集
     * （1~2 秒）会被当成死循环掐断——实测小米健康 fetch/detailUi 全被误杀。
     *
     * 只在专用线程上读写（宿主动作与 Promise 落地都在该线程）。
     */
    private val callPendingTokens = mutableSetOf<String>()

    /**
     * 记录一次宿主异步调用，返回给 JS 的原值。
     *
     * token 来自 `HostFunctionDispatcher.pending(token)` 的编码，格式固定为
     * `<pending:token>`；非异步返回值原样透传。
     */
    private fun trackHostReply(reply: String): String {
        val token = pendingTokenOf(reply)
        if (token != null) synchronized(callPendingTokens) { callPendingTokens += token }
        return reply
    }

    /** 从 `<pending:token>` 里取出 token；不是异步标记时返回 null */
    private fun pendingTokenOf(reply: String): String? {
        if (!reply.startsWith("<pending:")) return null
        if (!reply.endsWith(">")) return null
        return reply.substring("<pending:".length, reply.length - 1).takeIf { it.isNotEmpty() }
    }

    /** 常驻泵每轮推进前执行的钩子（例如恢复会话上下文绑定）；在专用线程上调用 */
    @Volatile
    private var pumpHook: (() -> Unit)? = null

    /**
     * 在专用线程上初始化运行时并装载插件。
     *
     * @param modules 模块名 → 源码
     * @param entry 入口模块名
     * @param buildBridges 构造桥接（在专用线程上执行，便于拿到 runtime 后再包装）
     * @return 成功返回 true；任一环节失败返回 false 并保留失败原因
     */
    fun start(
        modules: Map<String, String>,
        entry: String,
        buildBridges: (JsRuntime) -> CompositeHostDispatcher,
    ): Result<Unit> {
        if (closed) return Result.failure(IllegalStateException("运行时已关闭"))

        return runCatching {
            val task = executor.submit<Result<Unit>> {
                try {
                    val rt = JsRuntime()
                    runtime = rt

                    // 先装桥接再执行模块：模块顶层代码可能就要用 ctx.*
                    val bridges = buildBridges(rt)
                    // 包一层再注册：宿主异步返回的 token 要在本次调用里被记住，
                    // 否则预算无法区分「在等宿主 I/O」与「同步空转」
                    rt.registerHostFunctions(
                        bridges.allFunctionNames,
                        HostFunctionDispatcher { name, argsJson ->
                            trackHostReply(bridges.invoke(name, argsJson))
                        },
                    )

                    rt.setModules(modules)
                    if ("ctx.http.get" in bridges.allFunctionNames) {
                        rt.evaluate("Object.defineProperty(ctx.http, 'supportsEch', {value:true}); void 0")
                    }
                    rt.evaluateModule(entry)

                    // 模块装载完再起泵：顶层代码还没跑之前推进 job queue 没有意义
                    startPump()

                    Result.success(Unit)
                } catch (e: Throwable) {
                    // 必须抓 Throwable 而不是 Exception：native 库加载失败抛的是
                    // UnsatisfiedLinkError，属于 Error 分支，`catch (Exception)` 接不住，
                    // 它会在专用线程里逃逸出去，把「插件跑不起来」升级成进程崩溃
                    Result.failure(e)
                }
            }
            task.get()
        }.getOrElse { Result.failure(it) }
    }

    /**
     * 暴露运行时引用，供 [JsSourcePlugin] 直接调用。
     *
     * 安全性由调用方保证：[JsSourcePlugin] 的调用全部发生在
     * 本类专用线程上（由 [runOnRuntime] 投递），不会跨线程使用。
     */
    fun runtimeRef(): JsRuntime =
        runtime ?: throw IllegalStateException("运行时未初始化或已关闭")

    /**
     * 在专用线程上执行一段针对运行时的操作。
     *
     * 会把 [ExecutionException] 拆开、重新抛出原本的异常：
     * 否则调用方 `catch (JsException)` 抓不到——JS 的抛错会被包成
     * `ExecutionException`，看起来像「未知错误」，契约层的兜底逻辑全部失效。
     */
    fun <T> runOnRuntime(block: (JsRuntime) -> T): T {
        val rt = runtimeRef()
        return try {
            executor.submit<T> { block(rt) }.get()
        } catch (e: java.util.concurrent.ExecutionException) {
            throw e.cause ?: e
        }
    }

    /** 调度一段异步任务到专用线程。 */
    fun launch(block: suspend () -> Unit) {
        scope.launch { block() }
    }

    /**
     * 把一段「只碰运行时」的操作投递到专用线程执行，不等待结果。
     *
     * 这是异步回灌的唯一入口：OkHttp 回调等工作在其它线程产生的结果，
     * 必须先投到这里再交给 QuickJS。直接在回调线程调 `resolvePromise`
     * 属于跨线程使用 `JSContext`，轻则静默失败，重则踩到已释放的上下文。
     *
     * 投递失败（运行时已关闭）时静默丢弃：调用方通常是网络回调，
     * 插件卸载后回调晚到是正常现象，不该再报错。
     */
    fun post(block: (JsRuntime) -> Unit) {
        if (closed) return
        runCatching {
            executor.execute {
                val rt = runtime ?: return@execute
                runCatching { block(rt) }
            }
        }
    }

    /**
     * 落地一个异步结果，并在同一线程上立刻推进 job queue。
     *
     * 两步必须绑在一起做：`resolvePromise` 只投递结果不推进微任务，
     * 若分两次投递，中间可能插入新调用，`await` 之后的代码会被推迟到
     * 下一个不相关的事件才能跑起来——表现为「偶发拿不到数据」。
     */
    fun resolveAndDrain(token: String, resultJson: String = "null", error: String? = null) {
        post { rt ->
            // 结果已回：本次调用不再处于「等宿主」状态
            synchronized(callPendingTokens) { callPendingTokens.remove(token) }
            rt.resolvePromise(token, resultJson, error)
            rt.drainJobs()
            lastActivityAt = System.currentTimeMillis()
        }
    }

    /** 最近一次实质推进（Promise 落地）的时间戳，供无活动超时判定 */
    fun lastActivityAt(): Long = lastActivityAt

    /**
     * 用一个宿主异步实现完成一次挂起调用。
     *
     * 语义与 `ctx.http.*` 一致：**立刻**返回 `<pending:token>`，让 JS 拿到
     * 挂起的 Promise 并让出专用线程；实现完成后自动用 [resolveAndDrain] 落地。
     * token 由本方法按插件 id + 自增序号生成，调用方不需要关心唯一性。
     *
     * @param block 在边车线程上运行、不碰 [JsRuntime] 的宿主操作
     * @param settle 成功值的 JSON 编码
     * @return 交给 JS 的 `<pending:token>` 标记
     */
    fun <T> hostAsync(
        block: suspend () -> T,
        settle: (T) -> String,
    ): String {
        val token = "host#$pluginId#${hostAsyncSeq.incrementAndGet()}"
        // 登记在预算账本里：等待用户操作期间没有任何 Promise 落地，
        // 不登记就会被上层当成同步空转
        synchronized(callPendingTokens) { callPendingTokens += token }
        // 不用 CompletableDeferred 的回调：deferred 回调跑在调度线程上，
        // 而落地必须回专用线程，用显式 launch + try/catch 更直白
        sidecarScope.launch {
            val result = runCatching { block() }
            result.fold(
                onSuccess = { value -> resolveAndDrain(token, settle(value)) },
                onFailure = { error ->
                    resolveAndDrain(token, error = error.message ?: "宿主操作失败")
                },
            )
        }
        return HostFunctionDispatcher.pending(token)
    }

    /**
     * 设置常驻泵每轮推进前的钩子。
     *
     * 泵会在没有调用进入的情况下继续推进 job queue，此时 JS 里的 `ctx.*`
     * 需要一个「当前上下文」。短时调用只会把上下文绑在自己那一次进入里，
     * 所以会话期间必须由钩子把会话上下文重新绑上，否则后台循环里的
     * `ctx.credentials` 之类会读到上一次调用留下的临时实例。
     */
    fun setPumpHook(hook: (() -> Unit)?) {
        pumpHook = hook
    }

    /**
     * 常驻泵：按固定间隔推进一次 job queue。
     *
     * 为什么需要它：`ctx.ws.recv` 这类宿主函数是拉取模型，插件用
     * 「后台 async 循环 + await」消费消息。循环的续体只有在 job queue
     * 被推进时才继续跑，而落地回调并非每次都会自己推进（例如只投递结果的
     * 回调线程）。没有泵时，后台循环会停在某个 await 上不再前进，
     * 表现为「连接还在、消息却不再处理」。
     *
     * 间隔分两档：本轮推进到了 job 就保持 5 ms；空转则退到 100 ms。
     *
     * 为什么不能一直 5 ms：那是每秒 200 次唤醒，每个存活插件运行时各一份。
     * 前台时用户感知不到，但应用常驻后台（前台服务让进程不被冻结）时，
     * 几千次/分钟的空转唤醒会持续打断 CPU 休眠，是待机耗电的主要来源之一。
     *
     * 空转退到 100 ms 不影响正确性：宿主异步结果落地走
     * [resolveAndDrain] 会直接推进 job queue，不依赖常驻泵；
     * 泵只兜底「没有回调自己推进」的后台循环，100 ms 的延迟不可感知。
     */
    private fun startPump() {
        scope.launch {
            var interval = PUMP_ACTIVE_INTERVAL_MILLIS
            while (true) {
                delay(interval)
                val ran = runCatching {
                    pumpHook?.invoke()
                    runtime?.drainJobs() ?: 0
                }.getOrDefault(0)
                interval = if (ran > 0) PUMP_ACTIVE_INTERVAL_MILLIS else PUMP_IDLE_INTERVAL_MILLIS
            }
        }
    }

    /**
     * 在专用线程上执行一段针对运行时的操作，并施加**单段同步执行预算**。
     *
     * ## 为什么需要独立预算
     *
     * 现有的「60 秒无进展」只覆盖「等宿主回调」：插件只要持续 `await`，
     * 计时就会被刷新。但 `for(;;){}` 这类**纯同步**死循环根本不会产生
     * Promise 落地，宿主线程会被永久占住——扫描、卸载、退出全部挂死。
     *
     * 这里从进入 JS 到真正返回计一次预算；超时即请求中断，
     * 让解释器在下一个安全点抛异常退出。
     *
     * # 判据：无进展，而不是总时长
     *
     * 早先这里用 `future.get(1000ms)` 直接限总时长，把「插件在等宿主 I/O」
     * 也当成死循环：一次正常的多次 HTTP 采集（1~2 秒）会被直接中断，
     * 表现为详情页整棵树加载不出来、同步永远失败。
     *
     * 现在的口径是：只要这段等待里还有**本调用发出的、尚未回结果的宿主异步操作**
     * （见 [callPendingTokens]），就认为插件在正常等待，预算重新计时；
     * 一旦所有异步结果都回来了、JS 却不返回，才是真的同步空转。
     * 另外保留 [HARD_LIMIT_MS] 兜底，避免宿主永不回调时无限等下去。
     *
     * ## 为什么超时后还要再等一小段
     *
     * `requestInterrupt` 是异步的：只置标志，解释器在安全点才检查。
     * 立即返回会让调用方以为线程空闲，实际仍在跑。短暂等待后无论是否退出
     * 都向上抛错，由上层决定隔离/重建。
     */
    fun <T> runOnRuntimeWithBudget(block: (JsRuntime) -> T): T {
        val rt = runtimeRef()
        // 每次调用单独一份「在等宿主」的账：上一次调用留下的 token 不属于本次
        synchronized(callPendingTokens) { callPendingTokens.clear() }
        val startedAt = System.nanoTime()
        // 专用线程是单线程：本次任务可能排在上一个调用后面。预算必须从**真正开始执行**
        // 时算起，否则排队时间会被算成「同步执行」，并发进入的调用全被误杀。
        val beganAt = java.util.concurrent.atomic.AtomicLong(0)
        val future = executor.submit<T> {
            beganAt.set(System.nanoTime())
            try {
                block(rt)
            } finally {
                synchronized(callPendingTokens) { callPendingTokens.clear() }
            }
        }
        var segmentStart = startedAt
        var countedFromStart = false
        while (true) {
            // 还没轮到自己：不计预算，只做低频等待
            val beganAtNs = beganAt.get()
            if (beganAtNs == 0L) {
                if (future.isDone) {
                    try {
                        return future.get()
                    } catch (e: java.util.concurrent.ExecutionException) {
                        throw e.cause ?: e
                    }
                }
                try {
                    return future.get(BUDGET_POLL_MS, TimeUnit.MILLISECONDS)
                } catch (_: java.util.concurrent.TimeoutException) {
                    continue
                } catch (e: java.util.concurrent.ExecutionException) {
                    throw e.cause ?: e
                }
            }
            if (!countedFromStart) {
                // 预算从真正开始执行那一刻算起，排队时间不算
                segmentStart = beganAtNs
                countedFromStart = true
            }
            val waited = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - segmentStart)
            if (waited >= SYNC_BUDGET_MS) {
                val waitingOnHost = synchronized(callPendingTokens) { callPendingTokens.isNotEmpty() }
                val totalMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - beganAtNs)
                if (waitingOnHost && totalMs < HARD_LIMIT_MS) {
                    // 在等宿主（HTTP/WS 等）：换一段预算继续等
                    segmentStart = System.nanoTime()
                } else {
                    runCatching { runtime?.requestInterrupt() }
                    runCatching { future.get(INTERRUPT_GRACE_MS, TimeUnit.MILLISECONDS) }
                    syncBudgetExceeded.incrementAndGet()
                    throw JsSyncBudgetExceededException(
                        "插件 $pluginId 连续 ${SYNC_BUDGET_MS}ms 无进展，已请求中断"
                    )
                }
            }
            try {
                return future.get(BUDGET_POLL_MS, TimeUnit.MILLISECONDS)
            } catch (e: java.util.concurrent.TimeoutException) {
                // 轮询到期只是「还没结束」，继续按上面的口径判断
            } catch (e: java.util.concurrent.ExecutionException) {
                throw e.cause ?: e
            }
        }
    }

    /** 单段同步预算超限的累计次数，供故障停用策略使用 */
    fun syncBudgetExceededCount(): Int = syncBudgetExceeded.get()

    /** 正常完成一次业务调用后清零，避免历史超时影响后续判定 */
    fun clearSyncBudgetFaults() {
        syncBudgetExceeded.set(0)
    }

    /**
     * 调用插件的 `onUnload` 钩子（尽力、有超时）。
     *
     * ## 为什么单独一个入口而不复用 [runOnRuntime]
     *
     * 卸载期不允许无限等待：插件可能在钩子里写死循环或阻塞 I/O。
     * 这里投递到专用线程后**限时等待**，超时即请求中断并返回失败，
     * 调用方据此继续回收，不会把关闭流程永久挂住。
     *
     * ## 不保证一定执行
     *
     * 运行时已关闭、中断态、或插件没实现 `onUnload` 时都会快速返回失败。
     * 因此**关键状态不能只靠这个钩子保存**——这是本任务的硬约束。
     *
     * @return 成功执行返回 success；超时、未实现或运行时不可用返回 failure
     */
    fun callUnloadHook(entryModule: String, timeoutMillis: Long): Result<Unit> {
        if (closed) return Result.failure(IllegalStateException("运行时已关闭"))
        val task = runCatching {
            executor.submit<Result<Unit>> {
                runCatching {
                    val rt = runtime ?: return@submit Result.failure(
                        IllegalStateException("运行时未初始化")
                    )
                    rt.callFunction(
                        moduleName = entryModule,
                        functionName = "onUnload",
                        argsJson = "[]",
                        callKey = "$pluginId#onUnload",
                    )
                    Result.success(Unit)
                }.getOrElse { Result.failure(it) }
            }
        }.getOrElse { return Result.failure(it) }

        return runCatching {
            task.get(timeoutMillis, TimeUnit.MILLISECONDS)
        }.getOrElse { error ->
            // 超时：请求中断，让解释器在下一次安全点退出。不等结果
            runCatching { runtime?.requestInterrupt() }
            Result.failure(
                if (error is java.util.concurrent.TimeoutException) {
                    IllegalStateException("onUnload 超过 ${timeoutMillis}ms 未完成，已请求中断")
                } else {
                    error
                }
            )
        }
    }

    override fun close() {
        if (closed) return
        closed = true
        // 加超时：若插件里有死循环，native 中断会兜底；这里再保一层，
        // 避免关停把调用方（扫描/退出流程）永久挂住。
        runCatching {
            executor.submit {
                runCatching { runtime?.close() }
                runtime = null
            }.get(CLOSE_TIMEOUT_SECONDS, TimeUnit.SECONDS)
        }
        scope.cancel()
        sidecarScope.cancel()
        sidecar.shutdownNow()
        executor.shutdownNow()
    }

    companion object {
        /** 关停等待上限：超时后放弃，交给 native 中断兜底 */
        private const val CLOSE_TIMEOUT_SECONDS = 5L

        /** 常驻泵的推进间隔（毫秒）：有 job 推进时的快档，取值理由见 [startPump] */
        private const val PUMP_ACTIVE_INTERVAL_MILLIS = 5L

        /** 常驻泵空转时的慢档间隔（毫秒），取值理由见 [startPump] */
        private const val PUMP_IDLE_INTERVAL_MILLIS = 100L

        /**
         * 单段同步执行预算：连续这么久没有任何进展即视为卡死，请求中断。
         *
         * 1 秒对「构建一整页界面」这类调用太紧：实测小米健康的 `detailUi`
         * 在渲染详情页时会连续跑一两秒（多次跨 native 读历史指标 + 拼节点树），
         * 被误杀后整页内容连带按钮一起消失。3 秒仍能在一个死循环上快速止损，
         * 而正常调用有充足余量。
         */
        const val SYNC_BUDGET_MS = 3_000L

        /** 请求中断后等待解释器退出的宽限 */
        private const val INTERRUPT_GRACE_MS = 500L

        /** 预算轮询粒度：比 SYNC_BUDGET_MS 小一个量级，判定误差可忽略 */
        private const val BUDGET_POLL_MS = 50L

        /**
         * 整次调用的硬上限（含等宿主 I/O）。
         *
         * 「无进展」口径不会因为等待而累计，但宿主回调可能永远不来；
         * 这里给一个总时长兜底，避免调用方被永久挂住。与会话侧的
         * 「60 秒无进展」保持同一量级。
         */
        private const val HARD_LIMIT_MS = 60_000L

        fun create(pluginId: String): JsPluginRuntime = JsPluginRuntime(pluginId)
    }
}
