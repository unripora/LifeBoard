package com.lifeboard.shared.repository.sqldelight

import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.db.PluginQueries
import com.lifeboard.shared.repository.PluginStore
import com.lifeboard.shared.repository.model.PluginCredentialRecord
import com.lifeboard.shared.repository.model.PluginRawRecord
import com.lifeboard.shared.repository.sqldelight.SqldelightMappers.toModel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map

/**
 * [PluginStore] 的 SQLDelight 实现。
 *
 * `cipherText` 是**已加密**的密文，加解密由平台侧的凭据保管负责，本类不碰明文。
 */
class SqldelightPluginStore(private val db: LifeBoardDb) : PluginStore {

    private val q: PluginQueries = db.pluginQueries

    override suspend fun getCredential(
        pluginId: String,
        slot: String,
        instanceId: String,
    ): String? = q.selectCredential(pluginId, instanceId, slot).executeAsOneOrNull()

    override suspend fun isCredentialSecret(
        pluginId: String,
        slot: String,
        instanceId: String,
    ): Boolean? = q.selectCredentialSecret(pluginId, instanceId, slot)
        .executeAsOneOrNull()
        ?.let { it != 0L }

    override suspend fun getCredentialSlots(pluginId: String, instanceId: String): List<String> =
        q.selectCredentialSlots(pluginId, instanceId).executeAsList()

    override suspend fun saveCredential(row: PluginCredentialRecord) {
        q.insertCredential(
            pluginId = row.pluginId,
            slot = row.slot,
            cipherText = row.cipherText,
            updatedAt = row.updatedAt,
            instanceId = row.instanceId,
            secret = if (row.secret) 1L else 0L,
        )
        // 本机重新写入即视为已重新登录，清掉该槽位的「需重登」提示
        q.deleteCredentialHint(row.pluginId, row.instanceId, row.slot)
    }

    override suspend fun deleteCredentialsByPlugin(pluginId: String): Int =
        q.deleteCredentialsByPlugin(pluginId).await().toInt()

    override suspend fun deleteCredentialsByInstance(pluginId: String, instanceId: String): Int =
        q.deleteCredentialsByInstance(pluginId, instanceId).await().toInt()

    override suspend fun deleteCredentialSlot(pluginId: String, slot: String, instanceId: String) {
        q.deleteCredentialSlot(pluginId, instanceId, slot)
    }

    override suspend fun getRawRecords(
        pluginId: String,
        from: String,
        to: String,
        instanceId: String,
    ): List<PluginRawRecord> =
        q.selectRawRecordsInRange(pluginId, instanceId, from, to).executeAsList().map { it.toModel() }

    override suspend fun earliestRawRecordDate(pluginId: String, instanceId: String): String? =
        q.selectEarliestRawRecordDate(pluginId, instanceId).executeAsOne().MIN

    override suspend fun latestRawRecordDate(pluginId: String, instanceId: String): String? =
        q.selectLatestRawRecordDate(pluginId, instanceId).executeAsOne().MAX

    override suspend fun insertRawRecords(rows: List<PluginRawRecord>) {
        q.transaction {
            rows.forEach { r ->
                q.insertRawRecord(
                    pluginId = r.pluginId,
                    date = r.date,
                    metricKey = r.metricKey,
                    timestamp = r.timestamp,
                    value_ = r.value,
                    detail = r.detail,
                    seq = r.seq.toLong(),
                    instanceId = r.instanceId,
                )
            }
        }
    }

    override suspend fun deleteRawRecords(
        pluginId: String,
        date: String,
        metricKey: String,
        instanceId: String,
    ): Int =
        q.deleteRawRecordsByDateAndMetric(pluginId, instanceId, date, metricKey).await().toInt()

    override suspend fun deleteRawRecordsByPlugin(pluginId: String): Int =
        q.deleteRawRecordsByPlugin(pluginId).await().toInt()

    override suspend fun deleteRawRecordsByInstance(pluginId: String, instanceId: String): Int =
        q.deleteRawRecordsByInstance(pluginId, instanceId).await().toInt()

    override suspend fun clearAllRawRecords(): Int =
        q.clearAllRawRecords().await().toInt()

    override suspend fun recordMetricQueries(
        pluginId: String,
        date: String,
        metricKeys: List<String>,
        instanceId: String,
    ) {
        q.transaction {
            // REPLACE 语义：同一天重复查询同一指标不该报主键冲突
            metricKeys.forEach { key -> q.insertMetricQuery(pluginId, date, key, instanceId) }
        }
    }

    override suspend fun getMetricQueries(
        pluginId: String,
        from: String,
        to: String,
        instanceId: String,
    ): List<String> =
        q.selectMetricQueriesInRange(pluginId, instanceId, from, to).executeAsList()

    override suspend fun earliestMetricQueryDate(pluginId: String, instanceId: String): String? =
        q.selectEarliestMetricQueryDate(pluginId, instanceId).executeAsOne().MIN

    override suspend fun deleteMetricQueriesByPlugin(pluginId: String): Int =
        q.deleteMetricQueriesByPlugin(pluginId).await().toInt()

    override suspend fun deleteMetricQueriesByInstance(pluginId: String, instanceId: String): Int =
        q.deleteMetricQueriesByInstance(pluginId, instanceId).await().toInt()

    override suspend fun clearAllMetricQueries(): Int =
        q.clearAllMetricQueries().await().toInt()
}
