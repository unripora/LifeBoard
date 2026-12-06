package com.lifeboard.shared.repository.sqldelight

import com.lifeboard.shared.db.DatabaseDriverFactory
import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.db.openDatabase
import com.lifeboard.shared.repository.PluginInstanceStore
import kotlinx.coroutines.runBlocking
import java.io.File
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** 插件账号实例仓储：默认实例懒创建、新实例标识格式、改名与软删语义。 */
class PluginInstanceStoreTest {

    private val dbFile = File.createTempFile("plugin-instance-", ".db").apply { delete() }
    private lateinit var db: LifeBoardDb

    private fun open(): LifeBoardDb {
        db = openDatabase(DatabaseDriverFactory(migrate = true), dbFile.absolutePath)
        return db
    }

    @AfterTest
    fun cleanup() {
        dbFile.delete()
    }

    @Test
    fun 默认实例懒创建且重复调用不覆盖名字() = runBlocking {
        val store = SqldelightPluginInstanceStore(open())

        val first = store.ensureDefault("p1")
        assertEquals(PluginInstanceStore.DEFAULT_INSTANCE_ID, first.instanceId)
        assertEquals(PluginInstanceStore.DEFAULT_LABEL, first.label)

        // 改名后再 ensure 不应把名字改回去
        store.rename("p1", first.instanceId, "主账号")
        val again = store.ensureDefault("p1")
        assertEquals("主账号", again.label)
        assertEquals(1, store.list("p1").size)
    }

    @Test
    fun 新建实例生成inst前缀且按创建顺序列出() = runBlocking {
        val store = SqldelightPluginInstanceStore(open())
        store.ensureDefault("p1")

        val a = store.create("p1", "账号 A")
        val b = store.create("p1", "账号 B")

        assertTrue(a.instanceId.startsWith("inst_"), "实际：${a.instanceId}")
        assertEquals(12, a.instanceId.removePrefix("inst_").length)
        assertTrue(a.instanceId != b.instanceId)

        val ids = store.list("p1").map { it.instanceId }
        assertEquals(3, ids.size)
        // 同一毫秒创建时按 id 兜底排序，这里只钉「默认实例在最前 + 两个新实例都在」
        assertEquals(PluginInstanceStore.DEFAULT_INSTANCE_ID, ids.first())
        assertTrue(a.instanceId in ids && b.instanceId in ids)
    }

    @Test
    fun 软删后不出现在列表但记录仍可查(): Unit = runBlocking {
        val store = SqldelightPluginInstanceStore(open())
        val instance = store.create("p1", "账号 A")

        store.softDelete("p1", instance.instanceId)

        assertTrue(store.list("p1").isEmpty())
        val deleted = store.get("p1", instance.instanceId)
        assertNotNull(deleted)
        assertNotNull(deleted.deletedAt)
    }

    @Test
    fun 删掉默认实例后不会自动复活() = runBlocking {
        val store = SqldelightPluginInstanceStore(open())
        store.ensureDefault("p1")

        store.softDelete("p1", PluginInstanceStore.DEFAULT_INSTANCE_ID)
        val again = store.ensureDefault("p1")

        assertNotNull(again.deletedAt, "默认实例已被软删，ensureDefault 不应把它复活")
        assertTrue(store.list("p1").isEmpty())
    }

    @Test
    fun 实例按插件隔离() = runBlocking {
        val store = SqldelightPluginInstanceStore(open())
        store.ensureDefault("p1")

        assertNull(store.ensureDefault("p2").deletedAt)
        assertEquals(1, store.list("p1").size)
        assertEquals(1, store.list("p2").size)
        assertNull(store.get("p2", "inst_ffffffffffff"))
    }
}
