package com.lifeboard.app.web

import android.content.Context
import android.content.Intent
import com.lifeboard.shared.plugin.session.OriginSession
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * 内置过盾界面的进程级入口：把 [WebChallengeActivity] 的「界面结果」桥成挂起结果。
 *
 * ## 为什么是单例而不是 Activity 绑定
 *
 * 插件 HTTP 桥在后台线程调用 `ensureSession`，此时不一定有界面存活；
 * 过盾又必须由 Activity 承载。这里用进程级单例持有唯一一段挂起会话，
 * 界面结束时回调 [deliver] / [cancelCurrent] 收口，与 `BarcodeScannerRegistry`
 * 的「注册表 + 界面桥接」是同一套思路，只是这里不需要长期绑定的实现对象。
 *
 * ## 并发与超时
 *
 * - 同一时刻只放行一个过盾会话：重复调用直接返回 null，不排队、不覆盖旧会话
 * - 90 秒未完成自动返回 null 并清理，避免调用方永久悬挂
 * - 启动 Activity 必须切主线程，且带上 `FLAG_ACTIVITY_NEW_TASK`（上下文可能是 Application）
 */
object WebChallengeLauncher {

    /** 与 [WebChallengeActivity] 的总超时保持一致 */
    private const val SESSION_TIMEOUT_MS = 90_000L

    /** 结果回调与 Activity 启动都跑在主线程 */
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    /** 保护 [current] 的读写；deliver 与 launch 可能在不同线程 */
    private val lock = Any()

    private class Session(val origin: String) {
        val result = CompletableDeferred<OriginSession?>()
    }

    @Volatile
    private var current: Session? = null

    /**
     * 拉起过盾界面并等待结果。
     *
     * @return 拿到 clearance 时返回带 cookie/UA 的会话；用户取消、超时或并发冲突返回 null
     */
    suspend fun launch(context: Context, origin: String): OriginSession? {
        val normalized = origin.trim()
        if (normalized.isEmpty()) return null

        val app = context.applicationContext
        val session = synchronized(lock) {
            // 已有会话在跑：直接失败，避免覆盖前一次的挂起结果
            if (current != null) return null
            Session(normalized).also { current = it }
        }

        try {
            return withTimeoutOrNull(SESSION_TIMEOUT_MS) {
                // 切主线程启动 Activity；启动失败则立即以 null 收口
                scope.launch { startActivitySafely(app, normalized, session) }
                session.result.await()
            }
        } finally {
            synchronized(lock) {
                if (current === session) current = null
            }
        }
    }

    private fun startActivitySafely(context: Context, origin: String, session: Session) {
        val intent = Intent(context, WebChallengeActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra(WebChallengeActivity.EXTRA_ORIGIN, origin)
        try {
            context.startActivity(intent)
        } catch (_: Throwable) {
            // Activity 未处于可启动状态：本次会话直接失败，别让调用方白等
            session.result.complete(null)
        }
    }

    /** 界面拿到 clearance 时由 [WebChallengeActivity] 回填 */
    internal fun deliver(cookie: String, userAgent: String) {
        val session = synchronized(lock) { current } ?: return
        session.result.complete(
            OriginSession(
                cookie = cookie,
                userAgent = userAgent,
                updatedAtMs = System.currentTimeMillis(),
            ),
        )
    }

    /** 界面被用户关闭 / 超时时由 [WebChallengeActivity] 回填 */
    internal fun cancelCurrent() {
        val session = synchronized(lock) { current } ?: return
        session.result.complete(null)
    }
}
