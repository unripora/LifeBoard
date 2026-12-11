package com.lifeboard.shared.repository

import com.lifeboard.shared.db.DatabaseDriverFactory
import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.repository.sqldelight.SqldelightDatasetStore
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * [DatasetStore] 的存储语义测试。
 *
 * 重点在三条容易「静默写错」的规则：
 * 1. 内容未变的重复发布不分配新 `seq`
 * 2. `replace` 后 `seq` 不从 0 重来
 * 3. 配额淘汰只删最旧、不影响新写入
 */
class DatasetStoreTest {

    private val db = LifeBoardDb(DatabaseDriverFactory(migrate = true).create(":memory:"))
    private val store = SqldelightDatasetStore(db)

    private val provider = "com.lifeboard.plugin.provider"
    private val key = "bills"

    private fun record(id: String, payload: String, at: Long = 0L) =
        DatasetPublishRecord(id = id, timestamp = at, payload = payload)

    private fun publish(
        records: List<DatasetPublishRecord>,
        mode: DatasetWriteMode = DatasetWriteMode.UPSERT,
        instance: String = "",
        maxRecords: Int = DatasetLimits.DEFAULT_MAX_RECORDS,
        maxRecordBytes: Int = DatasetLimits.DEFAULT_MAX_RECORD_BYTES,
        cursor: String = "",
        retentionDays: Int? = null,
    ): DatasetPublishResult = runBlocking {
        store.publish(
            DatasetPublishRequest(
                providerPluginId = provider,
                providerInstanceId = instance,
                datasetKey = key,
                schemaVersion = 1,
                mode = mode,
                cursor = cursor,
                records = records,
                maxRecords = maxRecords,
                maxRecordBytes = maxRecordBytes,
                retentionDays = retentionDays,
            ),
        )
    }

    private fun query(afterSeq: Long = 0, limit: Int = 200, instance: String = "") =
        runBlocking {
            store.query(
                DatasetQueryRequest(
                    providerPluginId = provider,
                    providerInstanceId = instance,
                    datasetKey = key,
                    afterSeq = afterSeq,
                    limit = limit,
                ),
            )
        }

    @Test
    fun 内容未变的重复发布是_no_op() {
        val first = publish(listOf(record("a", """{"n":1}""")))
        assertEquals(1, first.accepted)
        assertEquals(0, first.unchanged)
        assertEquals(1L, first.lastSeq)

        val second = publish(listOf(record("a", """{"n":1}""")))
        assertEquals(0, second.accepted)
        assertEquals(1, second.unchanged)
        assertEquals(1L, second.lastSeq, "内容未变不应分配新 seq")
    }

    @Test
    fun 内容变化才分配新_seq() {
        publish(listOf(record("a", """{"n":1}""")))
        val changed = publish(listOf(record("a", """{"n":2}""")))
        assertEquals(1, changed.accepted)
        assertEquals(2L, changed.lastSeq)
    }

    @Test
    fun replace_清空记录但_seq_继续递增() {
        publish(listOf(record("a", """{"n":1}"""), record("b", """{"n":2}""")))
        val replaced = publish(
            listOf(record("a", """{"n":1}""")),
            mode = DatasetWriteMode.REPLACE,
        )

        assertEquals(2, replaced.evicted, "replace 应清掉两条旧记录")
        assertEquals(1, replaced.accepted)
        assertEquals(3L, replaced.lastSeq, "replace 后 seq 必须从旧上界续")

        val page = query()
        assertNotNull(page)
        assertEquals(1, page.records.size)
        assertEquals(3L, page.records.single().seq)
        assertEquals("a", page.records.single().id)
    }

    @Test
    fun 按_seq_翻页且_nextSeq_正确() {
        publish(listOf(record("a", "1"), record("b", "2"), record("c", "3")))

        val page1 = query(limit = 2)!!
        assertEquals(listOf("a", "b"), page1.records.map { it.id })
        assertTrue(page1.hasMore)
        assertEquals(2L, page1.nextSeq)
        assertFalse(page1.hasGap)

        val page2 = query(afterSeq = page1.nextSeq, limit = 2)!!
        assertEquals(listOf("c"), page2.records.map { it.id })
        assertFalse(page2.hasMore)
        assertEquals(3L, page2.nextSeq)
    }

    @Test
    fun 配额超限淘汰最旧记录并前移_earliestSeq() {
        publish(listOf(record("a", "1"), record("b", "2")))
        val result = publish(listOf(record("c", "3")), maxRecords = 2)

        assertEquals(1, result.evicted)

        val page = query(afterSeq = 0)!!
        assertEquals(listOf("b", "c"), page.records.map { it.id })
        assertEquals(2L, page.earliestSeq, "最早的 a 已被淘汰")

        // 游标停在 0 已追不上 a(l)，必须报 gap
        assertTrue(page.hasGap)

        val resumed = query(afterSeq = 2)!!
        assertFalse(resumed.hasGap, "从 earliestSeq - 1 续读不应再报 gap")
        assertEquals(listOf("c"), resumed.records.map { it.id })
    }

    @Test
    fun 超过单条上限的记录被拒绝且不影响整批() {
        val result = publish(
            listOf(
                record("ok", "1"),
                record("too-big", "x".repeat(100)),
            ),
            maxRecordBytes = 16,
        )

        assertEquals(1, result.accepted)
        assertEquals(1, result.rejected)
        assertEquals(1L, result.lastSeq)

        val page = query()!!
        assertEquals(listOf("ok"), page.records.map { it.id })
    }

    @Test
    fun 非法_recordId_被拒绝() {
        val result = publish(listOf(record("", "1"), record("x".repeat(200), "2")))
        assertEquals(0, result.accepted)
        assertEquals(2, result.rejected)
    }

    @Test
    fun 从未发布时_query_返回_null() {
        assertNull(query())
    }

    @Test
    fun info_返回记录数与占用() {
        publish(listOf(record("a", """{"n":1}""")), cursor = "1767225600000")

        val info = runBlocking { store.info(provider, "", key) }
        assertNotNull(info)
        assertEquals(1L, info.recordCount)
        assertEquals(1, info.schemaVersion)
        assertEquals("1767225600000", info.cursor)
        assertTrue(info.totalBytes > 0)
    }

    @Test
    fun 按_provider_删除时清空记录与游标() {
        publish(listOf(record("a", "1"), record("b", "2")))

        val deleted = runBlocking { store.deleteByProvider(provider) }

        assertEquals(2, deleted)
        assertNull(query(), "记录与游标都应删除，query 回到未发布")
        assertTrue(runBlocking { store.listInstances(provider, key) }.isEmpty())
    }

    @Test
    fun 按实例删除不影响其他实例() {
        publish(listOf(record("a", "1")), instance = "inst_1")
        publish(listOf(record("b", "2")), instance = "inst_2")

        val deleted = runBlocking { store.deleteByProviderInstance(provider, "inst_1") }

        assertEquals(1, deleted)
        assertNull(query(instance = "inst_1"))
        assertEquals(1, query(instance = "inst_2")!!.records.size)
    }

    @Test
    fun 不同实例互相隔离() {
        publish(listOf(record("a", "1")), instance = "inst_1")
        publish(listOf(record("b", "2")), instance = "inst_2")

        assertEquals(1L, query(instance = "inst_1")!!.records.single().seq)
        assertEquals(1L, query(instance = "inst_2")!!.records.single().seq)
        assertEquals(listOf("inst_1", "inst_2"), runBlocking { store.listInstances(provider, key) })
    }

    @Test
    fun 保留期在发布时清理过期记录() {
        val now = System.currentTimeMillis()
        val result = publish(
            listOf(
                record("old", "1", at = now - 40L * 86_400_000L),
                record("fresh", "2", at = now),
            ),
            retentionDays = 30,
        )

        assertEquals(2, result.accepted)
        assertEquals(1, result.evicted)
        assertEquals(listOf("fresh"), query()!!.records.map { it.id })
    }

    @Test
    fun 清空单个数据集不影响其他数据集() {
        publish(listOf(record("a", "1"), record("b", "2")))
        runBlocking {
            store.publish(
                DatasetPublishRequest(
                    providerPluginId = provider,
                    providerInstanceId = "",
                    datasetKey = "notes",
                    schemaVersion = 1,
                    mode = DatasetWriteMode.UPSERT,
                    cursor = "",
                    records = listOf(record("c", "3")),
                    maxRecords = DatasetLimits.DEFAULT_MAX_RECORDS,
                    maxRecordBytes = DatasetLimits.DEFAULT_MAX_RECORD_BYTES,
                ),
            )
        }

        assertEquals(2, runBlocking { store.clear(provider, key) })
        val empty = query()!!
        assertTrue(empty.records.isEmpty())
        assertTrue(empty.hasGap, "清空未消费记录时必须提示缺口")
        assertEquals(2L, empty.lastSeq, "清空内容必须保留序号水位")
        assertEquals(listOf(""), runBlocking { store.listInstances(provider, key) })
        assertFalse(query(afterSeq = 2)!!.hasGap)
        assertEquals(3L, publish(listOf(record("new", "4"))).lastSeq)
        assertEquals("new", query(afterSeq = 2)!!.records.single().id)

        val notes = runBlocking {
            store.query(
                DatasetQueryRequest(
                    providerPluginId = provider,
                    providerInstanceId = "",
                    datasetKey = "notes",
                    afterSeq = 0,
                    limit = 10,
                ),
            )
        }
        assertEquals(1, notes!!.records.size)
    }
}
