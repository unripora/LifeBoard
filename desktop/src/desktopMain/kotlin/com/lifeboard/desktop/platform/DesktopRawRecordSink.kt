package com.lifeboard.desktop.platform

import com.lifeboard.desktop.plugin.DesktopPluginRepository
import com.lifeboard.shared.db.DatabaseStores
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.plugin.host.RawRecordSink
import kotlinx.coroutines.sync.withLock

/**
 * 插件上报的原始条目落库。
 *
 * 要同时喂两处，缺一处界面就会缺一块：
 * 1. **`metric` 表**——把条目归约成一个当天值，供仪表盘图表、每日记录使用。
 * 2. **`plugin_raw_record` 表**——保留每一条明细，供详情页「全部数据」展示。
 *
 * 归约粒度必须是「某天的某个指标」：先删掉这一格再整批插入。
 * 粒度再粗（按插件、按天）会在「这次只采到步数」时把睡眠的历史抹掉。
 */
internal class DesktopRawRecordSink(
    private val stores: DatabaseStores,
    private val repository: () -> DesktopPluginRepository,
) : RawRecordSink {

    /** 串行化写库：并发时 delete 与 insert 会交错，可能删掉刚写进去的那一批 */
    private val writeMutex = kotlinx.coroutines.sync.Mutex()

    override suspend fun stage(
        pluginId: String,
        metricKey: String,
        records: List<com.lifeboard.plugin.api.RawRecord>,
        date: String,
    ) {
        if (records.isEmpty() || date.isBlank()) return

        // 先落明细：它不依赖插件是否加载成功，插件被卸载后历史仍该看得到
        writeDetailsLocked(pluginId, metricKey, records, date)

        // 再归约成当天值。量纲必须取插件自己声明的那个，归约方式同样取插件声明
        val spec = repository().find(pluginId)?.metrics?.get(metricKey) ?: return
        val daily = when (spec.aggregate) {
            com.lifeboard.plugin.api.MetricAggregate.SUM -> records.sumOf { it.value }
            com.lifeboard.plugin.api.MetricAggregate.AVERAGE -> records.sumOf { it.value } / records.size
            com.lifeboard.plugin.api.MetricAggregate.LATEST ->
                records.maxByOrNull { it.timestamp }?.value ?: return
        }
        runCatching {
            stores.metricStore.saveMetric(
                com.lifeboard.core.model.MetricRecord(
                    source = com.lifeboard.plugin.api.SourceRef.Plugin(
                        pluginId = pluginId,
                        metricKey = metricKey,
                        displayName = spec.displayName,
                        bucket = spec.bucket,
                    ),
                    date = date,
                    value = daily,
                ),
            )
        }.onFailure {
            AppLogger.warn(
                "归约 $pluginId/$metricKey 的指标值失败：${it.message ?: it::class.simpleName}",
            )
        }
    }

    /**
     * 只写 `plugin_raw_record` 与查询痕迹，不碰 `metric`。
     *
     * 抽出来单独一条路径，是为了能脱离插件运行时验证它真的写了库。
     */
    internal suspend fun writeDetailsLocked(
        pluginId: String,
        metricKey: String,
        records: List<com.lifeboard.plugin.api.RawRecord>,
        date: String,
    ) {
        if (records.isEmpty() || date.isBlank()) return
        writeMutex.withLock {
            runCatching {
                stores.pluginStore.deleteRawRecords(pluginId, date, metricKey)
                stores.pluginStore.insertRawRecords(
                    records.mapIndexed { index, record ->
                        com.lifeboard.shared.repository.model.PluginRawRecord(
                            pluginId = pluginId,
                            date = date,
                            metricKey = metricKey,
                            timestamp = record.timestamp,
                            value = record.value,
                            detail = record.detail,
                            seq = index,
                        )
                    },
                )
                // 有条目说明这次确实查过，顺手补一条查询痕迹
                stores.pluginStore.recordMetricQueries(pluginId, date, listOf(metricKey))
            }.onFailure {
                AppLogger.warn(
                    "写入 $pluginId/$metricKey 的原始条目失败：${it.message ?: it::class.simpleName}",
                )
            }
        }
    }

    override suspend fun markQueried(pluginId: String, metricKey: String, date: String) {
        // 只记痕迹不写条目：详情页据此把「查过但没数据」的指标也列出来显示「暂无」
        if (pluginId.isBlank() || metricKey.isBlank() || date.isBlank()) return
        runCatching {
            stores.pluginStore.recordMetricQueries(pluginId, date, listOf(metricKey))
        }.onFailure {
            AppLogger.warn(
                "记录 $pluginId/$metricKey 的查询痕迹失败：${it.message ?: it::class.simpleName}",
            )
        }
    }
}
