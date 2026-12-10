package com.lifeboard.server.plugin

import com.lifeboard.shared.repository.PluginInstanceStore
import com.lifeboard.shared.repository.model.PluginInstanceRecord

/** 账号写入与采集注册联动：先落库，再让后续采集看到完整的新实例列表。 */
internal class PluginInstanceMutations(
    private val store: PluginInstanceStore,
    private val onChanged: suspend () -> Unit,
) {
    suspend fun create(pluginId: String, label: String): PluginInstanceRecord {
        store.ensureDefault(pluginId)
        val finalLabel = label.trim().ifEmpty { "账号 ${store.list(pluginId).size + 1}" }
        val record = store.create(pluginId, finalLabel)
        onChanged()
        return record
    }

    suspend fun rename(pluginId: String, instanceId: String, label: String): Boolean {
        if (label.isBlank()) return false
        store.rename(pluginId, instanceId, label.trim())
        onChanged()
        return true
    }

    suspend fun delete(pluginId: String, instanceId: String): Boolean {
        // 默认账号承载升级前的历史数据，不能删除。
        if (instanceId.isEmpty()) return false
        store.softDelete(pluginId, instanceId)
        onChanged()
        return true
    }
}
