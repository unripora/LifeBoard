package com.lifeboard.shared.service

import com.lifeboard.shared.repository.model.AppLogRecord
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * 运行日志服务（M5d）的单测。
 *
 * 覆盖分页口径、筛选组合、导出文本头部与清空联动；
 * 不与 Compose 的 `LogViewModel` 绑死，只断言桥接口径。
 */
class LogServiceTest {

    private fun record(id: Long, level: String = "INFO", message: String = "m$id", tag: String = "T") =
        AppLogRecord(id = id, level = level, tag = tag, location = "T.kt:$id", message = message, time = id * 1000)

    @Test
    fun `分页按时间倒序并给出 hasMore`() = runBlocking {
        val store = FakeLogStore((1L..5L).map { record(it) })
        val service = LogService(store, FakeAppInfo(), FakeTextExporter())

        val first = service.page(level = null, query = null, limit = 2, offset = 0)
        assertEquals(listOf(5000L, 4000L), first.records.map { it.time })
        assertEquals(5, first.total)
        assertTrue(first.hasMore)
        assertTrue(first.exportAvailable)

        val last = service.page(level = null, query = null, limit = 2, offset = 4)
        assertEquals(1, last.records.size)
        assertFalse(last.hasMore)
    }

    @Test
    fun `级别与关键字共同过滤`() = runBlocking {
        val store = FakeLogStore(
            listOf(
                record(1, level = "ERROR", message = "网络失败", tag = "Sync"),
                record(2, level = "INFO", message = "网络恢复", tag = "Sync"),
                record(3, level = "ERROR", message = "磁盘失败", tag = "Store"),
            ),
        )
        val service = LogService(store, FakeAppInfo())

        val dto = service.page(level = "ERROR", query = "网络", limit = 100, offset = 0)
        assertEquals(listOf(1L), dto.records.map { it.id })
        assertEquals("Sync", dto.records.single().tag)
    }

    @Test
    fun `未装配日志库时返回空页且不能导出`() = runBlocking {
        val service = LogService(null, FakeAppInfo(), FakeTextExporter())

        val dto = service.page(null, null, 100, 0)
        assertTrue(dto.records.isEmpty())
        assertEquals(0, dto.total)
        assertFalse(dto.hasMore)
        assertFalse(dto.exportAvailable)
        assertFalse(service.export(null, null).ok)
        assertFalse(service.clear().ok)
    }

    @Test
    fun `导出带环境头部与筛选说明`() = runBlocking {
        val store = FakeLogStore(listOf(record(1, level = "WARN", message = "慢查询", tag = "Db")))
        val exporter = FakeTextExporter()
        val service = LogService(store, FakeAppInfo(), exporter)

        val result = service.export(level = "WARN", query = "查询")

        assertTrue(result.ok)
        assertEquals("日志已导出", result.message)
        val content = exporter.lastContent.orEmpty()
        assertTrue(content.startsWith("# LifeBoard 运行日志"))
        assertTrue(content.contains("# 版本: 1.2.3 (com.lifeboard.app)"))
        assertTrue(content.contains("# 筛选: 级别=警告 关键字=查询"))
        assertTrue(content.contains("Db: 慢查询"))
        assertTrue(exporter.lastFileName.orEmpty().startsWith("LifeBoard_日志_"))
    }

    @Test
    fun `导出不可用时返回失败且不写文件`() = runBlocking {
        val exporter = FakeTextExporter(available = false)
        val service = LogService(FakeLogStore(listOf(record(1))), FakeAppInfo(), exporter)

        val result = service.export(null, null)
        assertFalse(result.ok)
        assertEquals("当前平台不支持导出", result.message)
        assertNull(exporter.lastFileName)
    }

    @Test
    fun `清空同时清日志与插件快照`() = runBlocking {
        val store = FakeLogStore(listOf(record(1), record(2)))
        val service = LogService(store, FakeAppInfo())

        val result = service.clear()

        assertTrue(result.ok)
        assertEquals("已清空日志与插件快照", result.message)
        assertTrue(store.records.isEmpty())
        assertEquals(1, store.snapshotClears)
    }
}
