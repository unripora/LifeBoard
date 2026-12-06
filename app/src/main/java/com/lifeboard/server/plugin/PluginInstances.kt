package com.lifeboard.server.plugin

import android.content.Context
import com.lifeboard.server.db.DatabaseProviders
import com.lifeboard.shared.repository.PluginInstanceStore
import com.lifeboard.shared.repository.model.PluginInstanceRecord
import kotlinx.coroutines.runBlocking

/**
 * 「这个插件现在有哪些账号要参与采集」的统一口径。
 *
 * 采集源注册、健康度检查、手动同步都要枚举实例。三处各查一遍库不是问题，
 * 问题在于**兜底规则必须一致**：默认账号在升级后可能还没有 `plugin_instance` 行
 * （老库只回填了有凭据的插件），此时必须仍按默认账号采集；
 * 而用户主动删掉的默认账号不能再被兜底「复活」。
 *
 * 这条判断只写在这里，避免三处各演化出一套。
 */
object PluginInstances {

    /** 需要采集/检查的实例；默认账号未落库时返回一个内存中的默认实例 */
    suspend fun list(context: Context, pluginId: String): List<PluginInstanceRecord> {
        val store = DatabaseProviders.pluginInstanceStore(context.applicationContext)
        val rows = store.list(pluginId)
        if (rows.isNotEmpty()) return rows

        // 有行但被软删时，list 为空是用户意图，不能再补默认账号
        val default = store.get(pluginId, PluginInstanceStore.DEFAULT_INSTANCE_ID)
        if (default != null) return emptyList()

        return listOf(
            PluginInstanceRecord(
                instanceId = PluginInstanceStore.DEFAULT_INSTANCE_ID,
                pluginId = pluginId,
                label = PluginInstanceStore.DEFAULT_LABEL,
            ),
        )
    }

    /**
     * 同步枚举口，供注册表这类没有挂起上下文的路径使用。
     *
     * 注册发生在扫描/撤销信任的临界区里，调用方本来就在做事关插件生命周期的同步操作；
     * 这里只有一次按主键前缀的小范围查询，不会引入可感知的阻塞。
     */
    fun listBlocking(context: Context, pluginId: String): List<PluginInstanceRecord> =
        runBlocking { list(context, pluginId) }
}
