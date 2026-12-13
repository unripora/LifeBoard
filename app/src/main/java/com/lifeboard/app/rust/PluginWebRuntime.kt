package com.lifeboard.app.rust

import android.content.Context
import com.lifeboard.app.web.AndroidWebChallengeProvider
import com.lifeboard.shared.platform.PluginHost
import com.lifeboard.shared.platform.PluginInvoker
import com.lifeboard.shared.plugin.fs.AndroidPluginFileSystem
import com.lifeboard.shared.plugin.session.OriginSessionStore
import com.lifeboard.shared.plugin.web.SharedPluginWebBackend
import com.lifeboard.shared.proxy.PluginProxyStore
import java.io.File

/**
 * 插件网页/受控网络的进程级单例（Phase 6.3）。
 *
 * 为什么必须共用一份：`SharedPluginWebBackend` 内部按插件缓存 CookieJar。
 * Rust 核心的 `http.fetch`、壳里的 `PluginProxyServer` 如果各建一个实例，
 * 同一个插件在这两条路径上会看到两份登录态——通过 `http.fetch` 登录后的 Cookie
 * 不会被代理端口带上，反之亦然。
 *
 * 放在 Application 进程级而不是 Activity：核心可能由 Application 或 Worker
 * 拉起（此时没有 Activity），网页能力不能依赖界面生命周期。
 */
object PluginWebRuntime {

    @Volatile
    private var backend: SharedPluginWebBackend? = null

    @Volatile
    private var proxyStore: PluginProxyStore? = null

    /**
     * 进程级 clearance 会话：与 JS 侧 `ctx.http` 同源语义。
     *
     * 后端的 `http.fetch`、本地代理端口与插件 JS 的 `ctx.http` 共用这一份，
     * 避免「一边过盾、另一边又重新过一遍」。`object` 属性本身按需初始化且线程安全。
     */
    val originSessionStore = OriginSessionStore("shared")

    /** 取（或首次创建）共享的网页后端；`plugins`/`invoker` 只在首次创建时使用。 */
    fun backend(
        context: Context,
        plugins: PluginHost,
        invoker: PluginInvoker,
    ): SharedPluginWebBackend =
        backend ?: synchronized(this) {
            backend ?: SharedPluginWebBackend(
                plugins = plugins,
                fileSystem = AndroidPluginFileSystem(context.applicationContext.filesDir),
                allowlistOverride = proxyStore(context)::allowlistOverride,
                webPageHook = { pluginId, instanceId, budgetMs, route ->
                    invoker.webPage(pluginId, instanceId, budgetMs, route)
                },
                originSessions = originSessionStore,
                challengeProvider = AndroidWebChallengeProvider(context.applicationContext),
            ).also { backend = it }
        }

    /**
     * 清掉某插件在共享网页后端里的登录态（CookieJar + 派生 client）。
     *
     * 由插件宿主在「卸载并清数据」「清除插件数据」时调用；后端尚未创建时无事可做。
     */
    fun clearPlugin(pluginId: String) {
        backend?.clearPlugin(pluginId)
    }

    /** 代理配置与审计的持久化；与 [backend] 使用同一份生效白名单。 */
    fun proxyStore(context: Context): PluginProxyStore =
        proxyStore ?: synchronized(this) {
            proxyStore ?: PluginProxyStore(
                File(context.applicationContext.filesDir, "plugin-proxy.json"),
            ).also { proxyStore = it }
        }
}
