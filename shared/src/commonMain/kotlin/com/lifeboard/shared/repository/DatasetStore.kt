package com.lifeboard.shared.repository

/**
 * 插件数据集总线（`ctx.dataset`）的**数据访问**契约。
 *
 * ## 角色边界
 *
 * provider 只能写自己的数据集，consumer 只能按 `seq` 游标读取——
 * 但这一层不判断「谁是谁」：provider 的 pluginId / instanceId 由调用方绑定，
 * 授权校验在桥接层完成。本接口只负责存储语义，保证两端实现行为一致。
 *
 * ## 内容寻址 upsert
 *
 * 同一 `(provider, instance, key, recordId)` 的 `data` 序列化文本完全相同时，
 * **不写库、不分配新 `seq`**。这是 provider「每轮重复发布同一批数据」的前提：
 * 没有它，全量发布会把每条都当成更新，`seq` 暴涨，consumer 被迫反复重消费。
 */

/** 写入模式。默认 [UPSERT]；[REPLACE] 会先清空该数据集再写入（seq 不重置）。 */
enum class DatasetWriteMode {
    UPSERT,
    REPLACE,
}

/**
 * 一条待发布的记录。
 *
 * [payload] 是 `data` 的 JSON 文本；宿主只比较文本是否相同，不解释内容。
 */
data class DatasetPublishRecord(
    val id: String,
    val timestamp: Long,
    val payload: String,
)

/**
 * 一次发布请求。
 *
 * @param maxRecords 该数据集允许保留的最大记录数，来自 manifest 声明
 * @param maxRecordBytes 单条 `data` 的序列化字节上限，来自 manifest 声明
 */
data class DatasetPublishRequest(
    val providerPluginId: String,
    val providerInstanceId: String,
    val datasetKey: String,
    val schemaVersion: Int,
    val mode: DatasetWriteMode,
    val cursor: String,
    val records: List<DatasetPublishRecord>,
    val maxRecords: Int,
    val maxRecordBytes: Int,
    /** manifest 声明的保留天数；null 表示不按时间淘汰。每次发布顺带清理过期记录 */
    val retentionDays: Int? = null,
)

/**
 * 一次发布的结果。
 *
 * - [accepted]：内容变化、分配了新 `seq` 的记录数
 * - [unchanged]：内容未变、按 no-op 跳过的记录数
 * - [rejected]：非法或超过单条上限、未写入的记录数
 * - [evicted]：因配额或 [DatasetWriteMode.REPLACE] 被删除的记录数
 *
 * 三个计数之和不一定等于请求条数：`replace` 会先清空旧记录，
 * [evicted] 包含被清掉的旧记录，与本次传入的记录数无关。
 */
data class DatasetPublishResult(
    val accepted: Int,
    val unchanged: Int,
    val rejected: Int,
    val evicted: Int,
    val lastSeq: Long,
    val updatedAt: Long,
)

/** 一次增量读取请求。`instanceId` 为空表示由存储层按「默认/唯一实例」解析。 */
data class DatasetQueryRequest(
    val providerPluginId: String,
    val providerInstanceId: String,
    val datasetKey: String,
    val afterSeq: Long,
    val limit: Int,
)

/** 一条已落库的数据集记录。 */
data class DatasetStoredRecord(
    val seq: Long,
    val id: String,
    val timestamp: Long,
    val payload: String,
)

/**
 * 一次增量读取的结果。
 *
 * [hasGap] 为真表示 `earliestSeq` 之前已有记录被淘汰，consumer 的游标
 * 追不回那段数据。**不能**把 gap 当成「没有新数据」静默重置游标。
 */
data class DatasetQueryResult(
    val records: List<DatasetStoredRecord>,
    val nextSeq: Long,
    val hasMore: Boolean,
    val hasGap: Boolean,
    val earliestSeq: Long?,
    val lastSeq: Long,
    val updatedAt: Long,
)

/** 数据集元信息。 */
data class DatasetInfo(
    val recordCount: Long,
    val totalBytes: Long,
    val lastSeq: Long,
    val earliestSeq: Long?,
    val updatedAt: Long,
    val schemaVersion: Int,
    val cursor: String,
)

/**
 * 授权判定请求。桥接层把它交给授权存储，决定 consumer 能否读取。
 *
 * 这里只描述「谁要读谁」，不包含授权策略——策略见 `plugin_dataset_grant`。
 */
data class DatasetGrantRequest(
    val consumerPluginId: String,
    val providerPluginId: String,
    val providerInstanceId: String,
    val datasetKey: String,
    val schemaVersion: Int,
)

/**
 * 一条消费授权。
 *
 * [declarationDigest] 是 provider 发布声明（key/schema/展示名）的摘要：
 * provider 改了声明，旧授权自然对不上，需要重新询问用户。
 * 包内容升级**不**改变它——包更新由既有信任机制负责。
 */
data class DatasetGrantRecord(
    val consumerPluginId: String,
    val providerPluginId: String,
    val providerInstanceId: String,
    val datasetKey: String,
    val schemaVersion: Int,
    val declarationDigest: String,
    val grantedAt: Long,
)

/**
 * 数据集读取授权的存储契约。
 *
 * 授权由宿主界面写入，插件无法自行授权或提权。查询时只有一条路：
 * 命中 `(consumer, provider, instance, key, schema)` 且**声明摘要仍一致**才算授权有效。
 */
interface DatasetGrantStore {

    /** 命中且声明摘要一致返回 true；记录不存在或摘要已变返回 false */
    suspend fun isGranted(request: DatasetGrantRequest, declarationDigest: String): Boolean

    suspend fun grantsByConsumer(consumerPluginId: String): List<DatasetGrantRecord>

    suspend fun grantsByProvider(providerPluginId: String): List<DatasetGrantRecord>

    suspend fun grant(record: DatasetGrantRecord)

    suspend fun revoke(
        consumerPluginId: String,
        providerPluginId: String,
        providerInstanceId: String,
        datasetKey: String,
        schemaVersion: Int,
    )

    /** consumer 卸载/清数据时清掉它作为消费方的授权，返回删除行数 */
    suspend fun deleteByConsumer(consumerPluginId: String): Int

    /** provider 卸载/清数据时清掉别人对它的授权，返回删除行数 */
    suspend fun deleteByProvider(providerPluginId: String): Int

    /** 只清某个账号实例的 provider 授权，返回删除行数 */
    suspend fun deleteByProviderInstance(providerPluginId: String, instanceId: String): Int
}

/** 数据集总线的默认限额。manifest 未声明时按这些值处理。 */
object DatasetLimits {
    const val DEFAULT_MAX_RECORDS = 5000
    const val DEFAULT_MAX_RECORD_BYTES = 8192
    const val DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024

    /** manifest 可声明的最大配额，必须与 Rust 数据集契约保持一致。 */
    const val MAX_RETENTION_DAYS = 36_500
    const val MAX_DATASET_RECORDS = 50_000
    const val MAX_DATASET_RECORD_BYTES = DEFAULT_MAX_TOTAL_BYTES

    /** 单次发布最多记录数与总字节数，超限整体报错，让 provider 分批 */
    const val MAX_PUBLISH_RECORDS = 500
    const val MAX_PUBLISH_BYTES = 1024 * 1024

    /** 单次查询最多返回条数 */
    const val MAX_QUERY_RECORDS = 500

    /** `record.id` 长度上限 */
    const val MAX_RECORD_ID_LENGTH = 128
}

interface DatasetStore {

    suspend fun publish(request: DatasetPublishRequest): DatasetPublishResult

    /** 增量读取；该数据集从未发布过返回 null（对应 `DATASET_NOT_FOUND`）。 */
    suspend fun query(request: DatasetQueryRequest): DatasetQueryResult?

    suspend fun info(
        providerPluginId: String,
        providerInstanceId: String,
        datasetKey: String,
    ): DatasetInfo?

    /** 某 provider 的某数据集有哪些账号实例发布过，用于消歧 */
    suspend fun listInstances(providerPluginId: String, datasetKey: String): List<String>

    /**
     * 清空某 provider 的某个数据集（全部账号实例），返回删除的记录数。
     *
     * 只动这一份数据：其他插件、同插件其他数据集都不受影响。
     * 保留各实例的 lastSeq，重新发布时继续递增，保证消费方旧游标仍可续读。
     */
    suspend fun clear(providerPluginId: String, datasetKey: String): Int

    /** 卸载/清数据：删除该 provider 全部数据集记录与游标，返回删除的记录数 */
    suspend fun deleteByProvider(providerPluginId: String): Int

    /** 只清一个账号实例的数据集记录与游标，返回删除的记录数 */
    suspend fun deleteByProviderInstance(providerPluginId: String, instanceId: String): Int
}
