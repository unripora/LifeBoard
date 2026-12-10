package com.lifeboard.shared.plugin.js

import com.lifeboard.jsengine.HostFunctionDispatcher
import com.lifeboard.shared.plugin.json.PluginJson
import com.lifeboard.shared.plugin.json.PluginJsonArray
import com.lifeboard.shared.plugin.json.PluginJsonObject
import com.lifeboard.shared.repository.DatasetGrantRequest
import com.lifeboard.shared.repository.DatasetLimits
import com.lifeboard.shared.repository.DatasetPublishRecord
import com.lifeboard.shared.repository.DatasetPublishRequest
import com.lifeboard.shared.repository.DatasetQueryRequest
import com.lifeboard.shared.repository.DatasetStore
import com.lifeboard.shared.repository.DatasetWriteMode
import kotlinx.coroutines.runBlocking

/**
 * 把数据集总线暴露给 JS 的 `ctx.dataset.*`。
 *
 * ## 能写谁、能读谁
 *
 * - **写**：`pluginId` 与 `instanceId` 来自加载器绑定，JS 参数里没有这两个字段，
 *   因此插件无法伪造归属去写别人的数据集。
 * - **读**：只能读 manifest `consumes` 声明过的数据集，且必须通过授权判定。
 *   未声明返回 `DATASET_NOT_DECLARED`，未授权返回 `DATASET_NOT_GRANTED`，
 *   不会用空数组冒充成功。
 *
 * ## 错误码放在消息前缀
 *
 * 宿主函数只能返回文本或抛异常，没有结构化信封通道。这里统一返回
 * `DATASET_XXX: 可读原因`，插件按前缀分支，宿主日志也能直接筛。
 *
 * ## 发布内容是 JSON 文本
 *
 * 宿主不解释 `data` 的字段含义，只把序列化文本交给存储层做内容寻址比较。
 * 为了内容比较稳定，整数（含 `5.0`）统一规范成 `5`。
 */
class JsDatasetBridge(
    private val store: DatasetStore,
    private val pluginIdProvider: () -> String,
    private val instanceIdProvider: () -> String,
    private val declarationsProvider: () -> List<JsDatasetDeclaration>,
    private val consumptionsProvider: () -> List<JsDatasetConsumption>,
    /**
     * 授权判定。为 null 表示授权体系尚未装配——此时**一律拒绝读取**，
     * 不提供「默认放行」的捷径。
     */
    private val grantChecker: (suspend (DatasetGrantRequest) -> Boolean)? = null,
) : HostFunctionDispatcher {

    fun functionNames(): List<String> = JsHostFunctions.DATASET

    override fun invoke(name: String, argsJson: String): String {
        val args = runCatching { PluginJsonArray(argsJson) }.getOrElse { PluginJsonArray() }
        return try {
            when (name) {
                "ctx.dataset.publish" -> publish(args.optJSONObject(0))
                "ctx.dataset.query" -> query(args.optJSONObject(0))
                "ctx.dataset.info" -> info(args.optJSONObject(0))
                else -> HostFunctionDispatcher.error("unknown host function: $name")
            }
        } catch (e: Exception) {
            HostFunctionDispatcher.error(e.message ?: "dataset call failed")
        }
    }

    // ---------- 发布 ----------

    private fun publish(options: PluginJsonObject?): String {
        if (options == null) return fail("DATASET_INVALID_ARGUMENT", "publish 需要选项对象")

        val key = options.optString("key").trim()
        val declaration = declarationsProvider().firstOrNull { it.key == key }
            ?: return fail("DATASET_NOT_DECLARED", "未在 manifest.datasets 声明数据集 \"$key\"")
        val schema = options.optInt("schema", 0)
        if (schema != declaration.schema) {
            return fail(
                "DATASET_SCHEMA_MISMATCH",
                "数据集 \"$key\" 的 schema 是 ${declaration.schema}，发布时传的是 $schema",
            )
        }

        val mode = when (options.optString("mode", "upsert").trim().lowercase()) {
            "", "upsert" -> DatasetWriteMode.UPSERT
            "replace" -> DatasetWriteMode.REPLACE
            else -> return fail("DATASET_INVALID_ARGUMENT", "publish.mode 只能是 upsert / replace")
        }

        val recordsArray = options.optJSONArray("records")
            ?: return fail("DATASET_INVALID_ARGUMENT", "publish 需要 records 数组")
        if (recordsArray.length() > DatasetLimits.MAX_PUBLISH_RECORDS) {
            return fail(
                "DATASET_BATCH_TOO_LARGE",
                "单次发布最多 ${DatasetLimits.MAX_PUBLISH_RECORDS} 条，本次 ${recordsArray.length()} 条",
            )
        }

        val records = ArrayList<DatasetPublishRecord>(recordsArray.length())
        var totalBytes = 0
        for (index in 0 until recordsArray.length()) {
            val item = recordsArray.optJSONObject(index)
                ?: return fail("DATASET_INVALID_ARGUMENT", "records[$index] 必须是对象")
            val payload = dataToJsonText(item)
                ?: return fail("DATASET_INVALID_ARGUMENT", "records[$index].data 缺失或不是 JSON 值")
            totalBytes += payload.encodeToByteArray().size
            records += DatasetPublishRecord(
                id = item.optString("id"),
                timestamp = item.optLong("at", 0L),
                payload = payload,
            )
        }
        if (totalBytes > DatasetLimits.MAX_PUBLISH_BYTES) {
            return fail(
                "DATASET_BATCH_TOO_LARGE",
                "单次发布总大小 ${totalBytes} 字节，超过 ${DatasetLimits.MAX_PUBLISH_BYTES}",
            )
        }

        val result = runBlocking {
            store.publish(
                DatasetPublishRequest(
                    providerPluginId = pluginIdProvider(),
                    providerInstanceId = instanceIdProvider(),
                    datasetKey = key,
                    schemaVersion = schema,
                    mode = mode,
                    cursor = options.optString("cursor"),
                    records = records,
                    maxRecords = declaration.maxRecords ?: DatasetLimits.DEFAULT_MAX_RECORDS,
                    maxRecordBytes = declaration.maxRecordBytes
                        ?: DatasetLimits.DEFAULT_MAX_RECORD_BYTES,
                    retentionDays = declaration.retentionDays,
                ),
            )
        }

        return PluginJsonObject().apply {
            put("accepted", result.accepted)
            put("unchanged", result.unchanged)
            put("rejected", result.rejected)
            put("evicted", result.evicted)
            put("lastSeq", result.lastSeq)
            put("updatedAt", result.updatedAt)
        }.toString()
    }

    /** 把 `data` 转成稳定的 JSON 文本；缺失或无法表达时返回 null。 */
    private fun dataToJsonText(record: PluginJsonObject): String? {
        if (!record.has("data")) return null
        val value = record.opt("data") ?: return null
        return when {
            value === PluginJsonObject.NULL -> "null"
            value is PluginJsonObject -> value.toString()
            value is PluginJsonArray -> value.toString()
            value is String -> PluginJson.quote(value)
            value is Boolean -> value.toString()
            // 整数统一成无小数点的形态：5.0 与 5 必须视为同一内容，
            // 否则 provider 每次重发都会分配新 seq
            value is Double ->
                if (value.isFinite() && value == value.toLong().toDouble()) {
                    value.toLong().toString()
                } else {
                    value.toString()
                }
            else -> PluginJson.quote(value.toString())
        }
    }

    // ---------- 读取 ----------

    private fun query(options: PluginJsonObject?): String {
        if (options == null) return fail("DATASET_INVALID_ARGUMENT", "query 需要选项对象")

        val provider = options.optString("provider").trim()
        val key = options.optString("key").trim()
        val schema = options.optInt("schema", 0)
        if (provider.isEmpty()) return fail("DATASET_INVALID_ARGUMENT", "query 需要 provider")
        if (key.isEmpty()) return fail("DATASET_INVALID_ARGUMENT", "query 需要 key")

        val selfId = pluginIdProvider()
        if (provider != selfId) {
            val consumption = consumptionsProvider()
                .firstOrNull { it.provider == provider && it.key == key }
                ?: return fail(
                    "DATASET_NOT_DECLARED",
                    "未在 manifest.consumes 声明 $provider/$key",
                )
            if (schema != consumption.schema) {
                return fail(
                    "DATASET_SCHEMA_MISMATCH",
                    "consumes 声明 $provider/$key 的 schema 是 ${consumption.schema}，传的是 $schema",
                )
            }
        } else {
            val declaration = declarationsProvider().firstOrNull { it.key == key }
                ?: return fail("DATASET_NOT_DECLARED", "未在 manifest.datasets 声明数据集 \"$key\"")
            if (schema != declaration.schema) {
                return fail(
                    "DATASET_SCHEMA_MISMATCH",
                    "数据集 \"$key\" 的 schema 是 ${declaration.schema}，传的是 $schema",
                )
            }
        }

        val instance = resolveInstance(
            provider = provider,
            key = key,
            requested = options.optString("instanceId").trim(),
            selfId = selfId,
        ) ?: return fail(
            "DATASET_INSTANCE_AMBIGUOUS",
            "$provider/$key 存在多个账号实例，请显式传 instanceId",
        )

        if (provider != selfId) {
            grantedError(provider, instance, key, schema)?.let { return it }
        }

        val afterSeq = options.optLong("afterSeq", 0L).coerceAtLeast(0L)
        val limit = options.optInt("limit", DEFAULT_QUERY_LIMIT)
            .coerceIn(1, DatasetLimits.MAX_QUERY_RECORDS)

        val result = runBlocking {
            store.query(
                DatasetQueryRequest(
                    providerPluginId = provider,
                    providerInstanceId = instance,
                    datasetKey = key,
                    afterSeq = afterSeq,
                    limit = limit,
                ),
            )
        } ?: return fail("DATASET_NOT_FOUND", "$provider/$key 尚未发布任何数据")

        return PluginJsonObject().apply {
            put("records", recordsToJson(result.records))
            put("nextSeq", result.nextSeq)
            put("hasMore", result.hasMore)
            put("hasGap", result.hasGap)
            val earliest = result.earliestSeq
            if (earliest == null) putNull("earliestSeq") else put("earliestSeq", earliest)
            put("lastSeq", result.lastSeq)
            put("providerInstanceId", instance)
            put("updatedAt", result.updatedAt)
        }.toString()
    }

    private fun info(options: PluginJsonObject?): String {
        if (options == null) return fail("DATASET_INVALID_ARGUMENT", "info 需要选项对象")

        val provider = options.optString("provider").trim()
        val key = options.optString("key").trim()
        val schema = options.optInt("schema", 0)
        if (provider.isEmpty()) return fail("DATASET_INVALID_ARGUMENT", "info 需要 provider")
        if (key.isEmpty()) return fail("DATASET_INVALID_ARGUMENT", "info 需要 key")

        val selfId = pluginIdProvider()
        var displayName = ""
        if (provider != selfId) {
            val consumption = consumptionsProvider()
                .firstOrNull { it.provider == provider && it.key == key }
                ?: return fail(
                    "DATASET_NOT_DECLARED",
                    "未在 manifest.consumes 声明 $provider/$key",
                )
            if (schema != consumption.schema) {
                return fail(
                    "DATASET_SCHEMA_MISMATCH",
                    "consumes 声明 $provider/$key 的 schema 是 ${consumption.schema}，传的是 $schema",
                )
            }
        } else {
            val declaration = declarationsProvider().firstOrNull { it.key == key }
                ?: return fail("DATASET_NOT_DECLARED", "未在 manifest.datasets 声明数据集 \"$key\"")
            if (schema != declaration.schema) {
                return fail(
                    "DATASET_SCHEMA_MISMATCH",
                    "数据集 \"$key\" 的 schema 是 ${declaration.schema}，传的是 $schema",
                )
            }
            displayName = declaration.displayName.orEmpty()
        }

        val instance = resolveInstance(
            provider = provider,
            key = key,
            requested = options.optString("instanceId").trim(),
            selfId = selfId,
        ) ?: return fail(
            "DATASET_INSTANCE_AMBIGUOUS",
            "$provider/$key 存在多个账号实例，请显式传 instanceId",
        )

        if (provider != selfId) {
            grantedError(provider, instance, key, schema)?.let { return it }
        }

        val info = runBlocking { store.info(provider, instance, key) }
            ?: return fail("DATASET_NOT_FOUND", "$provider/$key 尚未发布任何数据")

        return PluginJsonObject().apply {
            put("displayName", displayName)
            put("recordCount", info.recordCount)
            put("totalBytes", info.totalBytes)
            put("lastSeq", info.lastSeq)
            val earliest = info.earliestSeq
            if (earliest == null) putNull("earliestSeq") else put("earliestSeq", earliest)
            put("updatedAt", info.updatedAt)
            put("schema", info.schemaVersion)
            put("providerInstanceId", instance)
        }.toString()
    }

    // ---------- 工具 ----------

    /**
     * 解析实例：自己用当前实例；别人省略时按「默认 → 唯一」消歧，多个则返回 null。
     */
    private fun resolveInstance(
        provider: String,
        key: String,
        requested: String,
        selfId: String,
    ): String? {
        if (provider == selfId) return instanceIdProvider()
        if (requested.isNotEmpty()) return requested

        val instances = runBlocking { store.listInstances(provider, key) }
        if (instances.isEmpty()) return ""
        if (instances.contains("")) return ""
        return instances.singleOrNull()
    }

    private fun grantedError(
        provider: String,
        instance: String,
        key: String,
        schema: Int,
    ): String? {
        // 把授权请求的关键字段拼进消息：宿主界面据此渲染「允许 xxx 读取 yyy」，
        // 插件日志也能直接看出是哪一条声明需要用户确认
        val detail = "provider=$provider instance=\"$instance\" key=$key schema=$schema"
        val checker = grantChecker
            ?: return fail("DATASET_NOT_GRANTED", "读取 $provider/$key 需要用户授权（$detail）")
        val granted = runBlocking {
            checker(
                DatasetGrantRequest(
                    consumerPluginId = pluginIdProvider(),
                    providerPluginId = provider,
                    providerInstanceId = instance,
                    datasetKey = key,
                    schemaVersion = schema,
                ),
            )
        }
        return if (granted) {
            null
        } else {
            fail("DATASET_NOT_GRANTED", "读取 $provider/$key 需要用户授权（$detail）")
        }
    }

    private fun recordsToJson(records: List<com.lifeboard.shared.repository.DatasetStoredRecord>): PluginJsonArray {
        val array = PluginJsonArray()
        records.forEach { record ->
            array.put(
                PluginJsonObject().apply {
                    put("seq", record.seq)
                    put("id", record.id)
                    put("at", record.timestamp)
                    putJsonValue("data", record.payload)
                },
            )
        }
        return array
    }

    /**
     * 把已存下的 JSON 文本原样还原成 JSON 值写入响应。
     *
     * 不把 `data` 作为字符串下发：consumer 拿到 `{"amount":12}` 时应当直接读字段，
     * 而不是先 `JSON.parse` 一次，否则所有消费方都要重复这一步。
     */
    private fun PluginJsonObject.putJsonValue(key: String, payload: String) {
        val wrapper = runCatching { PluginJsonObject("""{"data":$payload}""") }.getOrNull()
        val value = wrapper?.opt("data")
        when {
            value == null || value === PluginJsonObject.NULL -> putNull(key)
            value is PluginJsonObject -> put(key, value)
            value is PluginJsonArray -> put(key, value)
            value is String -> put(key, value)
            value is Boolean -> put(key, value)
            value is Double -> put(key, value)
            else -> putNull(key)
        }
    }

    private fun fail(code: String, message: String): String = HostFunctionDispatcher.error("$code: $message")

    private companion object {
        /** `query.limit` 缺省值 */
        const val DEFAULT_QUERY_LIMIT = 200
    }
}
