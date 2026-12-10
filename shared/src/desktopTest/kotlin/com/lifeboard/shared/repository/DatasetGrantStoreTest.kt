package com.lifeboard.shared.repository

import com.lifeboard.shared.db.DatabaseDriverFactory
import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.repository.sqldelight.SqldelightDatasetGrantStore
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * [DatasetGrantStore] 测试。
 *
 * 核心只有一条：**找不到记录或摘要不一致都必须返回未授权**，
 * 不存在任何默认放行的分支。
 */
class DatasetGrantStoreTest {

    private val db = LifeBoardDb(DatabaseDriverFactory(migrate = true).create(":memory:"))
    private val store = SqldelightDatasetGrantStore(db)

    private val consumer = "com.lifeboard.plugin.consumer"
    private val provider = "com.lifeboard.plugin.provider"

    private fun request(instance: String = "", schema: Int = 1) = DatasetGrantRequest(
        consumerPluginId = consumer,
        providerPluginId = provider,
        providerInstanceId = instance,
        datasetKey = "bills",
        schemaVersion = schema,
    )

    private fun record(
        instance: String = "",
        digest: String = "digest-1",
        schema: Int = 1,
        consumerId: String = consumer,
    ) = DatasetGrantRecord(
        consumerPluginId = consumerId,
        providerPluginId = provider,
        providerInstanceId = instance,
        datasetKey = "bills",
        schemaVersion = schema,
        declarationDigest = digest,
        grantedAt = 1000L,
    )

    @Test
    fun 未授权时返回_false() {
        assertFalse(runBlocking { store.isGranted(request(), "digest-1") })
    }

    @Test
    fun 摘要一致才算授权() {
        runBlocking { store.grant(record()) }

        assertTrue(runBlocking { store.isGranted(request(), "digest-1") })
        assertFalse(runBlocking { store.isGranted(request(), "digest-2") })
    }

    @Test
    fun 实例或_schema_不同视为未授权() {
        runBlocking { store.grant(record(instance = "inst_1")) }

        assertFalse(runBlocking { store.isGranted(request(instance = "inst_2"), "digest-1") })
        assertFalse(runBlocking { store.isGranted(request(instance = "inst_1", schema = 2), "digest-1") })
    }

    @Test
    fun 撤销后立即失效() {
        runBlocking { store.grant(record()) }
        runBlocking { store.revoke(consumer, provider, "", "bills", 1) }

        assertFalse(runBlocking { store.isGranted(request(), "digest-1") })
    }

    @Test
    fun 重复授权是覆盖而不是新增() {
        runBlocking {
            store.grant(record(digest = "digest-1"))
            store.grant(record(digest = "digest-2"))
        }

        assertEquals(1, runBlocking { store.grantsByConsumer(consumer) }.size)
        assertFalse(runBlocking { store.isGranted(request(), "digest-1") })
        assertTrue(runBlocking { store.isGranted(request(), "digest-2") })
    }

    @Test
    fun 按_consumer_provider_实例级联清理() {
        runBlocking {
            store.grant(record(instance = ""))
            store.grant(record(instance = "inst_1"))
            store.grant(record(consumerId = "other.consumer"))
        }

        assertEquals(1, runBlocking { store.deleteByProviderInstance(provider, "inst_1") })
        assertEquals(1, runBlocking { store.grantsByConsumer("other.consumer") }.size)

        assertEquals(1, runBlocking { store.deleteByConsumer(consumer) })
        assertTrue(runBlocking { store.grantsByConsumer(consumer) }.isEmpty())

        assertEquals(1, runBlocking { store.deleteByProvider(provider) })
    }
}
