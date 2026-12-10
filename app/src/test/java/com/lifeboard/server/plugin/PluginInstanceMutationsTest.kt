package com.lifeboard.server.plugin

import com.lifeboard.shared.repository.PluginInstanceStore
import com.lifeboard.shared.repository.model.PluginInstanceRecord
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 覆盖账号库写入后的真实采集清单变化，默认账号和其他插件不能丢失。 */
class PluginInstanceMutationsTest {
    @Test
    fun `新建改名删除立即更新采集清单且默认账号保留`() = runBlocking {
        val store = MemoryInstances()
        var providers = emptyList<PluginInstanceRecord>()
        var refreshes = 0
        val mutations = PluginInstanceMutations(store) {
            providers = store.list("demo")
            refreshes++
        }
        val created = mutations.create("demo", "")
        assertEquals("账号 2", created.label)
        assertEquals(listOf("", created.instanceId), providers.map { it.instanceId })
        assertTrue(mutations.rename("demo", created.instanceId, " 新名称 "))
        assertEquals("新名称", providers.last().label)
        assertTrue(mutations.delete("demo", created.instanceId))
        assertEquals(listOf(""), providers.map { it.instanceId })
        assertTrue(store.get("demo", created.instanceId)?.deletedAt != null)
        assertEquals(3, refreshes)
        assertFalse(mutations.delete("demo", ""))
        assertFalse(mutations.rename("demo", "", "   "))
        assertEquals(3, refreshes)
    }

    @Test
    fun `数据库写入失败不会发布未持久化账号`() = runBlocking {
        val store = MemoryInstances(failCreate = true)
        var refreshed = false
        val mutations = PluginInstanceMutations(store) { refreshed = true }
        val result = runCatching { mutations.create("demo", "第二账号") }
        assertTrue(result.isFailure)
        assertFalse(refreshed)
        assertEquals(listOf(""), store.list("demo").map { it.instanceId })
    }

    private class MemoryInstances(private val failCreate: Boolean = false) : PluginInstanceStore {
        private val records = linkedMapOf<Pair<String, String>, PluginInstanceRecord>()
        override suspend fun list(pluginId: String) = records.values
            .filter { it.pluginId == pluginId && it.deletedAt == null }
        override suspend fun get(pluginId: String, instanceId: String) = records[pluginId to instanceId]
        override suspend fun ensureDefault(pluginId: String, label: String): PluginInstanceRecord =
            records.getOrPut(pluginId to "") { PluginInstanceRecord("", pluginId, label) }
        override suspend fun create(pluginId: String, label: String): PluginInstanceRecord {
            check(!failCreate) { "模拟写入失败" }
            val record = PluginInstanceRecord("inst_${records.size}", pluginId, label)
            records[pluginId to record.instanceId] = record
            return record
        }
        override suspend fun rename(pluginId: String, instanceId: String, label: String) {
            val key = pluginId to instanceId
            records[key]?.let { records[key] = it.copy(label = label) }
        }
        override suspend fun softDelete(pluginId: String, instanceId: String) {
            val key = pluginId to instanceId
            records[key]?.let { records[key] = it.copy(deletedAt = 1L) }
        }
    }
}
