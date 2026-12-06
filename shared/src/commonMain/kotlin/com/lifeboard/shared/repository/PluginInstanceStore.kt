package com.lifeboard.shared.repository

import com.lifeboard.shared.repository.model.PluginInstanceRecord

/**
 * 插件账号实例的**数据访问**契约。
 *
 * 实例是宿主分配的稳定标识：默认实例固定为空串（升级前的数据全部落在它下面），
 * 新实例为 `inst_` + 12 位十六进制。`label` 只用于展示，改名不影响历史数据。
 *
 * 删除是软删：指标与趋势要保留，能否继续采集由业务层（宿主）判断。
 */
interface PluginInstanceStore {

    /** 某个插件下**未删除**的实例，按创建时间升序 */
    suspend fun list(pluginId: String): List<PluginInstanceRecord>

    /** 取单个实例；不存在返回 null。已软删的实例仍会返回（带 deletedAt） */
    suspend fun get(pluginId: String, instanceId: String): PluginInstanceRecord?

    /**
     * 确保默认实例存在并返回它。
     *
     * 已存在时原样返回，**不会**把软删的默认实例复活——否则用户删掉默认账号后，
     * 下次启动它会自己冒出来。
     */
    suspend fun ensureDefault(pluginId: String, label: String = DEFAULT_LABEL): PluginInstanceRecord

    /** 新建一个实例，自动生成 `inst_` 前缀的标识 */
    suspend fun create(pluginId: String, label: String): PluginInstanceRecord

    /** 改名。实例不存在时静默忽略（界面可能拿着过期的 id） */
    suspend fun rename(pluginId: String, instanceId: String, label: String)

    /** 软删。已删除的实例不会出现在 [list] 里，历史数据保留 */
    suspend fun softDelete(pluginId: String, instanceId: String)

    companion object {
        const val DEFAULT_LABEL: String = "默认账号"
        const val DEFAULT_INSTANCE_ID: String = ""
    }
}
