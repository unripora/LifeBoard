package com.lifeboard.shared.repository

import com.lifeboard.shared.log.AppLogger

/**
 * 「清除某个插件产生的全部数据」的编排，两端共用。
 *
 * ## 为什么需要这一层
 *
 * 一次彻底清除要动这些地方：插件私有目录（平台相关）、凭据、`metric`、
 * `source_health`、`metric_meta`、`plugin_raw_record` 与 `plugin_metric_query`。
 * 桌面端与 Android 端各写一份的话，「少删一张表」这种遗漏几乎必然发生，
 * 表现是「清完数据，详情页还列着查过的指标」——而用户已经看不到插件了，
 * 只会以为清除失败。
 *
 * 平台差异只剩「私有目录在哪」，收成一个 [deleteDataDir] 回调。
 *
 * ## 为什么每一步单独兜底
 *
 * 清理是**尽力而为**的动作：目录里的文件可能正被别的进程占用，
 * 某张表也可能本来就没有该插件的行。任何一步失败都不该让后面的步骤跳过——
 * 尤其是「凭据没删掉」这种后果，比「历史数据多留了几行」严重得多。
 *
 * @param metricKeys 保留旧签名供调用方兼容；删除指标与健康度现按插件 ID 前缀处理，
 *   因此不依赖当前 manifest 声明，历史上已移除的指标也会清理
 */
class PluginDataPurger(
    private val pluginStore: PluginStore,
    private val metricStore: MetricStore,
    private val clearCredentials: suspend (pluginId: String) -> Unit,
    private val deleteDataDir: (pluginId: String) -> Unit,
    /** 数据集总线存储；为 null 时跳过数据集清理（历史调用点可继续不传） */
    private val datasetStore: DatasetStore? = null,
    /** 数据集授权存储；为 null 时跳过授权清理 */
    private val datasetGrantStore: DatasetGrantStore? = null,
) {

    @Suppress("UNUSED_PARAMETER")
    suspend fun purge(pluginId: String, metricKeys: Collection<String>) {
        step("删除私有目录") { deleteDataDir(pluginId) }
        step("清除凭据") { clearCredentials(pluginId) }

        // metric / source_health 没有 pluginId 列；按固定前缀删除可覆盖已从 manifest 移除的指标
        step("删除插件全部指标") { metricStore.deleteMetricsByPlugin(pluginId) }
        step("删除插件全部健康度") { metricStore.deleteSourceHealthByPlugin(pluginId) }
        step("删除指标元数据") { metricStore.deleteMetricMetaByPlugin(pluginId) }
        step("删除原始条目") { pluginStore.deleteRawRecordsByPlugin(pluginId) }
        step("删除查询痕迹") { pluginStore.deleteMetricQueriesByPlugin(pluginId) }

        // 数据集总线：作为 provider 的数据与游标、作为 provider 被授予的读取权、
        // 作为 consumer 获得的读取权，三处都要清，否则会出现孤儿数据或指向已卸插件的授权
        step("删除数据集记录") { datasetStore?.deleteByProvider(pluginId) }
        step("删除数据集授权（作为提供方）") { datasetGrantStore?.deleteByProvider(pluginId) }
        step("删除数据集授权（作为使用方）") { datasetGrantStore?.deleteByConsumer(pluginId) }
    }

    /**
     * 只清一个账号实例：凭据、指标、健康度、原始条目与查询痕迹。
     *
     * **不动插件私有目录**：目录当前是「一个插件一份」，按实例删会连带清掉
     * 其他账号的文件。目录粒度在宿主改造（M2）后按实例分区，届时再补。
     * 也不动 `metric_meta`：那份元数据是插件级的，多账号共用。
     */
    suspend fun purgeInstance(pluginId: String, instanceId: String) {
        step("清除实例凭据") { pluginStore.deleteCredentialsByInstance(pluginId, instanceId) }
        step("删除实例指标") { metricStore.deleteMetricsByPluginInstance(pluginId, instanceId) }
        step("删除实例健康度") { metricStore.deleteSourceHealthByPluginInstance(pluginId, instanceId) }
        step("删除实例原始条目") { pluginStore.deleteRawRecordsByInstance(pluginId, instanceId) }
        step("删除实例查询痕迹") { pluginStore.deleteMetricQueriesByInstance(pluginId, instanceId) }

        // provider 侧按实例可精确清理；consumer 授权记录不带账号维度（授权属于插件本身），
        // 删一个账号不应连带撤销其他账号的读取权，因此这里不动 consumer grants
        step("删除实例数据集记录") { datasetStore?.deleteByProviderInstance(pluginId, instanceId) }
        step("删除实例数据集授权（作为提供方）") {
            datasetGrantStore?.deleteByProviderInstance(pluginId, instanceId)
        }
    }

    private inline fun step(what: String, block: () -> Unit) {
        runCatching(block).onFailure {
            AppLogger.warn("清除插件数据时「$what」失败：${it.message ?: it::class.simpleName}")
        }
    }
}
