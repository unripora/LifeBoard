package com.lifeboard.shared.repository.sqldelight

import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.db.PluginQueries
import com.lifeboard.shared.repository.DatasetGrantRecord
import com.lifeboard.shared.repository.DatasetGrantRequest
import com.lifeboard.shared.repository.DatasetGrantStore

/**
 * [DatasetGrantStore] 的 SQLDelight 实现。
 *
 * 授权判定只做两件事：找到那条记录、比较声明摘要。
 * 没有任何「默认放行」分支——找不到就是未授权。
 */
class SqldelightDatasetGrantStore(private val db: LifeBoardDb) : DatasetGrantStore {

    private val q: PluginQueries = db.pluginQueries

    override suspend fun isGranted(
        request: DatasetGrantRequest,
        declarationDigest: String,
    ): Boolean {
        val row = q.selectDatasetGrant(
            request.consumerPluginId,
            request.providerPluginId,
            request.providerInstanceId,
            request.datasetKey,
            request.schemaVersion.toLong(),
        ).executeAsOneOrNull() ?: return false
        return row.declarationDigest == declarationDigest
    }

    override suspend fun grantsByConsumer(consumerPluginId: String): List<DatasetGrantRecord> =
        q.selectDatasetGrantsByConsumer(consumerPluginId).executeAsList().map { it.toRecord() }

    override suspend fun grantsByProvider(providerPluginId: String): List<DatasetGrantRecord> =
        q.selectDatasetGrantsByProvider(providerPluginId).executeAsList().map { it.toRecord() }

    override suspend fun grant(record: DatasetGrantRecord) {
        q.upsertDatasetGrant(
            consumerPluginId = record.consumerPluginId,
            providerPluginId = record.providerPluginId,
            providerInstanceId = record.providerInstanceId,
            datasetKey = record.datasetKey,
            schemaVersion = record.schemaVersion.toLong(),
            declarationDigest = record.declarationDigest,
            grantedAt = record.grantedAt,
        )
    }

    override suspend fun revoke(
        consumerPluginId: String,
        providerPluginId: String,
        providerInstanceId: String,
        datasetKey: String,
        schemaVersion: Int,
    ) {
        q.deleteDatasetGrant(
            consumerPluginId,
            providerPluginId,
            providerInstanceId,
            datasetKey,
            schemaVersion.toLong(),
        )
    }

    override suspend fun deleteByConsumer(consumerPluginId: String): Int =
        q.deleteDatasetGrantsByConsumer(consumerPluginId).await().toInt()

    override suspend fun deleteByProvider(providerPluginId: String): Int =
        q.deleteDatasetGrantsByProvider(providerPluginId).await().toInt()

    override suspend fun deleteByProviderInstance(
        providerPluginId: String,
        instanceId: String,
    ): Int =
        q.deleteDatasetGrantsByProviderInstance(providerPluginId, instanceId).await().toInt()

    private fun com.lifeboard.shared.db.Plugin_dataset_grant.toRecord() = DatasetGrantRecord(
        consumerPluginId = consumerPluginId,
        providerPluginId = providerPluginId,
        providerInstanceId = providerInstanceId,
        datasetKey = datasetKey,
        schemaVersion = schemaVersion.toInt(),
        declarationDigest = declarationDigest,
        grantedAt = grantedAt,
    )
}
