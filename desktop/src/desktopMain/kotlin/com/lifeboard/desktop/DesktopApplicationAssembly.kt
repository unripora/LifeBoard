package com.lifeboard.desktop

import com.lifeboard.shared.bridge.ApplicationBridge
import com.lifeboard.shared.platform.PlatformDependencies
import com.lifeboard.shared.plugin.fs.DesktopPluginFileSystem
import com.lifeboard.shared.plugin.web.SharedPluginWebBackend
import com.lifeboard.shared.proxy.PluginProxyServer
import com.lifeboard.shared.proxy.PluginProxyStore
import com.lifeboard.shared.service.ApplicationServices
import java.io.File

/**
 * 业务核心的唯一装配工厂（Phase 1.1）。
 *
 * 旧 JCEF 壳与新 Tauri 核心都在这里构造 `ApplicationServices` / `ApplicationBridge`
 * / 本地代理，避免出现两套业务后端。壳的差异只体现在注入的
 * [com.lifeboard.desktop.platform.DesktopShellCapabilities]。
 */
internal object DesktopApplicationAssembly {

    /**
     * 装配结果。持有代理是为了壳退出时能主动停掉监听线程
     * （监听线程里的 `runBlocking` fetch 可能还挂着）。
     */
    class Core(
        val bridge: ApplicationBridge,
        val proxy: PluginProxyServer,
    )

    fun build(deps: PlatformDependencies): Core {
        // 代理端口与网页入口共用同一份插件包根目录；配置文件放在包根下，
        // 与插件包一起移动（例如用户整个目录备份）时白名单不会丢
        val fileSystem = DesktopPluginFileSystem()
        val proxyStore = PluginProxyStore(File(fileSystem.pluginsRoot(), ".proxy.json"))
        val web = SharedPluginWebBackend(
            plugins = deps.plugins,
            fileSystem = fileSystem,
            allowlistOverride = proxyStore::allowlistOverride,
        )
        val services = ApplicationServices(
            settings = deps.settings,
            info = deps.appInfo,
            dashboardStore = deps.dashboardStore,
            pluginHost = deps.plugins,
            panelScope = deps.panelScope,
            sourceHealth = deps.sourceHealth,
            // 规则分组显示应用名；查不到时 AppCatalog 会原样返回键
            appLabelResolver = { key -> deps.appCatalog.label(key) },
            widgets = deps.pluginWidgets,
            filePicker = deps.filePicker,
            pluginInvoker = deps.pluginInvoker,
            pluginDetailStore = deps.pluginDetailStore,
            collection = deps.collection,
            capture = deps.capture,
            appIcon = deps.appIcon,
            textExporter = deps.textExporter,
            logStore = deps.logStore,
            // 网页入口按插件包读取；与仓储各持一个只读实例，根目录相同
            web = web,
            // 桌面端没有通知权限/无障碍/LSPosed（M9）：状态页据此显示「当前平台没有」
            nativeStatus = deps.nativeStatus,
            // 规则页（S3）：列表、今日计数与应用选择
            ruleStore = deps.ruleStore,
            rulesBackend = deps.rules,
            appCatalog = deps.appCatalog,
            // 趋势页（S4）：桌面端窗口焦点记账的屏幕时长
            screenTime = deps.screenTime,
            // 提醒自检页（S5）
            remind = deps.remind,
        )
        val proxy = PluginProxyServer(web, proxyStore)
        val bridge = ApplicationBridge(services, proxy = proxy)
        // 配置里 enabled 时恢复监听；失败只打印，不影响核心启动
        runCatching { proxy.restore() }
        return Core(bridge, proxy)
    }
}
