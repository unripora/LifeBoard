package com.lifeboard.shared.repository.sqldelight

import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.db.PluginQueries
import com.lifeboard.shared.repository.DatasetInfo
import com.lifeboard.shared.repository.DatasetLimits
import com.lifeboard.shared.repository.DatasetPublishRequest
import com.lifeboard.shared.repository.DatasetPublishResult
import com.lifeboard.shared.repository.DatasetQueryRequest
import com.lifeboard.shared.repository.DatasetQueryResult
import com.lifeboard.shared.repository.DatasetStore
import com.lifeboard.shared.repository.DatasetStoredRecord
import com.lifeboard.shared.repository.DatasetWriteMode

/**
 * [DatasetStore] 的 SQLDelight 实现。
 *
 * ## 为什么 seq 只增不减
 *
 * `seq` 是 consumer 的游标基准：只要它重置，consumer 存下的 `nextSeq`
 * 就会指向一段不存在的数据，且**不会报错**，表现为「同步成功但没有新数据」。
 * 所以 `replace` 清空记录后仍从 `lastSeq` 继续，淘汰记录也不回退。
 *
 * ## 为什么按 payload 文本比较
 *
 * `data` 是插件自定的 JSON，宿主没有字段语义。序列化文本相同即视为同一内容——
 * 这是唯一一种两端（Kotlin / Rust）都能复现的比较方式。
 */
class SqldelightDatasetStore(private val db: LifeBoardDb) : DatasetStore {

    private val q: PluginQueries = db.pluginQueries

    override suspend fun publish(request: DatasetPublishRequest): DatasetPublishResult {
        val now = System.currentTimeMillis()
        var result: DatasetPublishResult? = null

        db.transaction {
            val state = q.selectDatasetState(
                request.providerPluginId,
                request.providerInstanceId,
                request.datasetKey,
            ).executeAsOneOrNull()

            var lastSeq = state?.lastSeq ?: 0L
            var evicted = 0

            if (request.mode == DatasetWriteMode.REPLACE) {
                // 清空后 seq 仍从旧 lastSeq 续：consumer 手里的游标不会错位
                evicted = q.selectDatasetStats(
                    request.providerPluginId,
                    request.providerInstanceId,
                    request.datasetKey,
                ).executeAsOne().recordCount.toInt()
                q.deleteDatasetRecords(
                    request.providerPluginId,
                    request.providerInstanceId,
                    request.datasetKey,
                )
            }

            var accepted = 0
            var unchanged = 0
            var rejected = 0

            request.records.forEach { record ->
                if (!isValidRecordId(record.id)) {
                    rejected++
                    return@forEach
                }
                val bytes = record.payload.encodeToByteArray().size
                if (bytes > request.maxRecordBytes ||
                    bytes > DatasetLimits.DEFAULT_MAX_TOTAL_BYTES
                ) {
                    rejected++
                    return@forEach
                }

                val old = q.selectDatasetRecord(
                    request.providerPluginId,
                    request.providerInstanceId,
                    request.datasetKey,
                    record.id,
                ).executeAsOneOrNull()

                // 内容寻址：序列化文本相同就是 no-op，不占新 seq、不增配额
                if (old != null && old.payload == record.payload) {
                    unchanged++
                    return@forEach
                }

                lastSeq += 1
                q.insertDatasetRecord(
                    providerPluginId = request.providerPluginId,
                    providerInstanceId = request.providerInstanceId,
                    datasetKey = request.datasetKey,
                    schemaVersion = request.schemaVersion.toLong(),
                    seq = lastSeq,
                    recordId = record.id,
                    timestamp = record.timestamp,
                    payload = record.payload,
                    bytes = bytes.toLong(),
                    createdAt = old?.createdAt ?: now,
                    updatedAt = now,
                )
                accepted++
            }

            evicted += clearExpired(request, now)
            evicted += enforceQuota(request)

            q.upsertDatasetState(
                providerPluginId = request.providerPluginId,
                providerInstanceId = request.providerInstanceId,
                datasetKey = request.datasetKey,
                schemaVersion = request.schemaVersion.toLong(),
                cursor = request.cursor,
                lastSeq = lastSeq,
                updatedAt = now,
            )

            result = DatasetPublishResult(
                accepted = accepted,
                unchanged = unchanged,
                rejected = rejected,
                evicted = evicted,
                lastSeq = lastSeq,
                updatedAt = now,
            )
        }

        return requireNotNull(result) { "publish 事务未产出结果" }
    }

    /**
     * 保留期淘汰：删掉 `timestamp` 早于 `now - retentionDays` 的记录，返回删除条数。
     *
     * 放在发布事务里做，因为发布是 provider 唯一的数据入口：
     * 每次发布顺带清理，避免为了一个定时任务引入单独的调度器。
     */
    private fun clearExpired(request: DatasetPublishRequest, now: Long): Int {
        val days = request.retentionDays ?: return 0
        if (days <= 0) return 0
        require(days <= DatasetLimits.MAX_RETENTION_DAYS) {
            "retentionDays 不能超过 ${DatasetLimits.MAX_RETENTION_DAYS}"
        }
        val cutoff = now - days.toLong() * 86_400_000L
        val expired = q.countExpiredDatasetRecords(
            request.providerPluginId,
            request.providerInstanceId,
            request.datasetKey,
            cutoff,
        ).executeAsOne().toInt()
        if (expired == 0) return 0
        q.deleteExpiredDatasetRecords(
            request.providerPluginId,
            request.providerInstanceId,
            request.datasetKey,
            cutoff,
        )
        return expired
    }

    /**
     * 配额淘汰：记录数或总字节超限时删除 `seq` 最小的记录，返回删除条数。
     *
     * 单条超过总字节上限的记录在写入前已被拒绝，因此这里一定能删到合规，
     * 不会出现「只剩一条却仍然超限」的死循环。
     */
    private fun enforceQuota(request: DatasetPublishRequest): Int {
        var evicted = 0
        var stats = q.selectDatasetStats(
            request.providerPluginId,
            request.providerInstanceId,
            request.datasetKey,
        ).executeAsOne()

        while (stats.recordCount > request.maxRecords.toLong() ||
            (stats.totalBytes ?: 0L) > DatasetLimits.DEFAULT_MAX_TOTAL_BYTES.toLong()
        ) {
            if (stats.recordCount == 0L) break
            q.deleteOldestDatasetRecords(
                request.providerPluginId,
                request.providerInstanceId,
                request.datasetKey,
                request.providerPluginId,
                request.providerInstanceId,
                request.datasetKey,
                1L,
            )
            evicted++
            stats = q.selectDatasetStats(
                request.providerPluginId,
                request.providerInstanceId,
                request.datasetKey,
            ).executeAsOne()
        }
        return evicted
    }

    override suspend fun query(request: DatasetQueryRequest): DatasetQueryResult? {
        val state = q.selectDatasetState(
            request.providerPluginId,
            request.providerInstanceId,
            request.datasetKey,
        ).executeAsOneOrNull()
        val stats = q.selectDatasetStats(
            request.providerPluginId,
            request.providerInstanceId,
            request.datasetKey,
        ).executeAsOne()

        if (state == null && stats.recordCount == 0L) return null

        val limit = request.limit.coerceIn(1, DatasetLimits.MAX_QUERY_RECORDS)
        // 多取一条判断 hasMore，避免再跑一次 COUNT
        val rows = q.selectDatasetRecordsAfterSeq(
            request.providerPluginId,
            request.providerInstanceId,
            request.datasetKey,
            request.afterSeq,
            limit.toLong() + 1,
        ).executeAsList()

        val hasMore = rows.size > limit
        val page = if (hasMore) rows.take(limit) else rows
        val earliest = stats.earliestSeq

        return DatasetQueryResult(
            records = page.map {
                DatasetStoredRecord(
                    seq = it.seq,
                    id = it.recordId,
                    timestamp = it.timestamp,
                    payload = it.payload,
                )
            },
            nextSeq = page.lastOrNull()?.seq ?: request.afterSeq,
            hasMore = hasMore,
            // 请求的游标与现存最早记录之间出现了空档：中间那段已被淘汰
            hasGap = if (earliest != null) earliest > request.afterSeq + 1
                else (state?.lastSeq ?: 0L) > request.afterSeq,
            earliestSeq = earliest,
            lastSeq = state?.lastSeq ?: stats.latestSeq ?: 0L,
            updatedAt = state?.updatedAt ?: 0L,
        )
    }

    override suspend fun info(
        providerPluginId: String,
        providerInstanceId: String,
        datasetKey: String,
    ): DatasetInfo? {
        val state = q.selectDatasetState(providerPluginId, providerInstanceId, datasetKey)
            .executeAsOneOrNull()
        val stats = q.selectDatasetStats(providerPluginId, providerInstanceId, datasetKey)
            .executeAsOne()
        if (state == null && stats.recordCount == 0L) return null

        return DatasetInfo(
            recordCount = stats.recordCount,
            totalBytes = stats.totalBytes ?: 0L,
            lastSeq = state?.lastSeq ?: stats.latestSeq ?: 0L,
            earliestSeq = stats.earliestSeq,
            updatedAt = state?.updatedAt ?: 0L,
            schemaVersion = state?.schemaVersion?.toInt() ?: 0,
            cursor = state?.cursor.orEmpty(),
        )
    }

    override suspend fun listInstances(providerPluginId: String, datasetKey: String): List<String> =
        q.selectDatasetInstances(providerPluginId, datasetKey).executeAsList()

    override suspend fun clear(providerPluginId: String, datasetKey: String): Int {
        var deleted = 0
        db.transaction {
            deleted = q.deleteDatasetByProviderKey(providerPluginId, datasetKey).value.toInt()
            // 只清内容与 provider 游标，lastSeq 必须续增，避免消费方旧游标漏读。
            q.selectDatasetInstances(providerPluginId, datasetKey).executeAsList().forEach { instance ->
                val state = q.selectDatasetState(providerPluginId, instance, datasetKey)
                    .executeAsOneOrNull() ?: return@forEach
                q.upsertDatasetState(
                    providerPluginId, instance, datasetKey, state.schemaVersion,
                    "", state.lastSeq, System.currentTimeMillis(),
                )
            }
        }
        return deleted
    }

    override suspend fun deleteByProvider(providerPluginId: String): Int {
        val deleted = q.deleteDatasetByProvider(providerPluginId).await().toInt()
        q.deleteDatasetStateByProvider(providerPluginId).await()
        return deleted
    }

    override suspend fun deleteByProviderInstance(
        providerPluginId: String,
        instanceId: String,
    ): Int {
        val deleted =
            q.deleteDatasetByProviderInstance(providerPluginId, instanceId).await().toInt()
        q.deleteDatasetStateByProviderInstance(providerPluginId, instanceId).await()
        return deleted
    }

    private fun isValidRecordId(id: String): Boolean =
        id.isNotEmpty() && id.length <= DatasetLimits.MAX_RECORD_ID_LENGTH
}
