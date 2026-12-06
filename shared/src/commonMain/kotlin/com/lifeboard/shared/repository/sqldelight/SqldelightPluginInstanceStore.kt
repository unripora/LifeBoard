package com.lifeboard.shared.repository.sqldelight

import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.db.PluginInstanceQueries
import com.lifeboard.shared.repository.PluginInstanceStore
import com.lifeboard.shared.repository.model.PluginInstanceRecord
import com.lifeboard.shared.repository.sqldelight.SqldelightMappers.toModel
import kotlin.random.Random

/**
 * [PluginInstanceStore] 的 SQLDelight 实现。
 *
 * 标识生成放在这里而不是调用方：`inst_` 前缀与长度是存储层约定，
 * 分散到两端（桌面/安卓）各拼一次，迟早会出现两种格式。
 */
class SqldelightPluginInstanceStore(db: LifeBoardDb) : PluginInstanceStore {

    private val q: PluginInstanceQueries = db.pluginInstanceQueries

    override suspend fun list(pluginId: String): List<PluginInstanceRecord> =
        q.selectInstances(pluginId).executeAsList().map { it.toModel() }

    override suspend fun get(pluginId: String, instanceId: String): PluginInstanceRecord? =
        q.selectInstance(pluginId, instanceId).executeAsOneOrNull()?.toModel()

    override suspend fun ensureDefault(
        pluginId: String,
        label: String,
    ): PluginInstanceRecord {
        val now = System.currentTimeMillis()
        q.insertInstanceIfAbsent(
            instanceId = PluginInstanceStore.DEFAULT_INSTANCE_ID,
            pluginId = pluginId,
            label = label,
            createdAt = now,
            updatedAt = now,
        )
        // 已存在（包括已软删）时原样返回，避免把用户删掉的默认账号复活
        return requireNotNull(q.selectInstance(pluginId, PluginInstanceStore.DEFAULT_INSTANCE_ID).executeAsOneOrNull()) {
            "默认实例写入后仍读不到：pluginId=$pluginId"
        }.toModel()
    }

    override suspend fun create(pluginId: String, label: String): PluginInstanceRecord {
        val now = System.currentTimeMillis()
        val record = PluginInstanceRecord(
            instanceId = newInstanceId(),
            pluginId = pluginId,
            label = label,
            createdAt = now,
            updatedAt = now,
        )
        q.insertInstance(
            instanceId = record.instanceId,
            pluginId = record.pluginId,
            label = record.label,
            createdAt = record.createdAt,
            updatedAt = record.updatedAt,
            deletedAt = null,
        )
        return record
    }

    override suspend fun rename(pluginId: String, instanceId: String, label: String) {
        q.renameInstance(
            label = label,
            updatedAt = System.currentTimeMillis(),
            pluginId = pluginId,
            instanceId = instanceId,
        )
    }

    override suspend fun softDelete(pluginId: String, instanceId: String) {
        val now = System.currentTimeMillis()
        q.softDeleteInstance(
            deletedAt = now,
            updatedAt = now,
            pluginId = pluginId,
            instanceId = instanceId,
        )
    }

    /** `inst_` + 12 位十六进制（48 位随机），与文档约定一致 */
    private fun newInstanceId(): String {
        val bytes = Random.nextBytes(6)
        val hex = bytes.joinToString(separator = "") { byte ->
            (byte.toInt() and 0xFF).toString(16).padStart(2, '0')
        }
        return "inst_$hex"
    }
}
