package com.lifeboard.desktop.platform

import com.lifeboard.shared.dashboard.DashboardLayout
import com.lifeboard.shared.panel.SourceHealthEntry
import com.lifeboard.shared.platform.DashboardBackend
import com.lifeboard.shared.platform.SourceHealthProbe
import com.lifeboard.shared.repository.CredentialVault
import com.lifeboard.shared.repository.DashboardStore

/**
 * 仪表盘默认布局。
 *
 * 逻辑与 Android 端完全一样，而且本来就是同一份 [DashboardLayout]；
 * 这里只是把 Store 交给它，没有第二份默认布局清单。
 */
internal class DesktopDashboardBackend(
    private val store: DashboardStore,
) : DashboardBackend {

    override suspend fun ensureDefaults() {
        DashboardLayout.ensureInitialized(store)
    }

    /** 判空口径必须与 [DashboardLayout.ensureInitialized] 一致（只看页签表） */
    override suspend fun isLayoutEmpty(): Boolean = store.getTabs().isEmpty()
}

/**
 * 健康度探测：桌面端没有通知监听与无障碍，没有任何源会因为「缺权限」而不健康。
 *
 * 返回空列表是**正确结果**而不是「未实现」——桌面端本来就该「所有源都健康」。
 */
internal object DesktopSourceHealthProbe : SourceHealthProbe {
    override suspend fun probeAll(): List<SourceHealthEntry> = emptyList()

    override fun openSettings(actionKey: String): Boolean = false
}

/**
 * 某插件的凭据存储。
 *
 * 共享的 [CredentialVault] 已经按 pluginId 分好槽位，这里只做转发：
 * 插件触不到 pluginId，越权在类型层面不可表达。
 */
internal class DesktopCredentialStore(
    private val pluginId: String,
    private val vault: CredentialVault,
) : com.lifeboard.plugin.api.CredentialStore {

    override suspend fun get(slot: String): String? = vault.read(pluginId, slot)

    override suspend fun put(slot: String, value: String) {
        vault.write(pluginId, slot, value)
    }

    override suspend fun remove(slot: String) {
        vault.clearSlot(pluginId, slot)
    }

    override suspend fun clear() {
        vault.clearPlugin(pluginId)
    }
}
