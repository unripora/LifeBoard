package com.lifeboard.shared.service

import com.lifeboard.plugin.api.SourceRef
import com.lifeboard.shared.platform.IpcDebugBackend
import com.lifeboard.shared.platform.RulesBackend
import com.lifeboard.shared.repository.RuleStore
import com.lifeboard.shared.repository.model.CaptureRuleRecord
import com.lifeboard.shared.repository.model.CustomSourceRecord
import com.lifeboard.shared.repository.model.RawNotificationRecord
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * 诊断服务（1.2）：通知源调试与 IPC 自检的口径。
 *
 * 匹配判定必须与采集通道一致，所以这里直接用真实 `CaptureRuleMatcher`
 * 跑内存数据，只把存储与平台能力换成假实现。
 */
class DiagnosticsServiceTest {

    @Test
    fun `通知源页返回通道状态与最近流水`() = runBlocking {
        val store = FakeDiagnosticsStore(
            raws = listOf(
                RawNotificationRecord(
                    id = 1,
                    packageName = "com.demo",
                    title = "打卡成功",
                    text = "今日学习完成",
                    matchedSources = "MANUAL",
                    postedAt = 1_000L,
                ),
            ),
        )
        val service = DiagnosticsService(store, FakeDiagnosticsBackend(listener = true, capture = false))

        val page = service.noticePage(limit = 30)

        assertTrue(page.listenerEnabled)
        assertFalse(page.accessibilityEnabled)
        assertEquals(1, page.raws.size)
        assertEquals("com.demo", page.raws[0].packageName)
        assertEquals(1_000L, page.raws[0].postedAt)
    }

    @Test
    fun `匹配测试命中未命中与参数缺失`() = runBlocking {
        val rules = listOf(
            CaptureRuleRecord(
                id = 1,
                packageName = "com.demo",
                sourceName = "MANUAL",
                includeKeywords = "打卡",
                excludeKeywords = "失败",
            ),
        )
        val service = DiagnosticsService(FakeDiagnosticsStore(rules = rules), FakeDiagnosticsBackend())

        val hit = service.noticeTestMatch("com.demo", "今日打卡成功")
        assertEquals(listOf("MANUAL"), hit.matchedSources)
        assertTrue(hit.message.contains("命中"))

        val miss = service.noticeTestMatch("com.demo", "打卡失败")
        assertTrue(miss.matchedSources.isEmpty())
        assertTrue(miss.message.contains("没有命中"))

        assertEquals("先选择要测试的应用", service.noticeTestMatch("", "打卡").message)
        assertEquals(
            "该应用还没有启用的规则",
            DiagnosticsService(FakeDiagnosticsStore(), FakeDiagnosticsBackend())
                .noticeTestMatch("com.other", "打卡").message,
        )
    }

    @Test
    fun `清理流水在未装配时返回 false`() = runBlocking {
        assertFalse(DiagnosticsService().noticeClearRaws())

        val store = FakeDiagnosticsStore()
        assertTrue(DiagnosticsService(store).noticeClearRaws())
        assertEquals(1, store.clearCalls)
    }

    @Test
    fun `IPC 自检按可用性降级并在动作后回状态`() = runBlocking {
        // 未装配 backend：明确不可用，不假装成功
        val unavailable = DiagnosticsService().ipcDebug("status")
        assertFalse(unavailable.available)
        assertTrue(unavailable.lines.isEmpty())

        val backend = FakeDiagnosticsIpc()
        val service = DiagnosticsService(ipc = backend)
        val write = service.ipcDebug("write")
        assertTrue(write.available)
        assertEquals(1, backend.writes)
        assertTrue(write.lines.contains("状态行"))
        assertEquals(0, backend.queues)

        service.ipcDebug("queue")
        assertEquals(1, backend.queues)
    }
}

/** 只要规则与流水两块；其余方法按「用例不涉及」显式报错，避免误用 */
private class FakeDiagnosticsStore(
    private val rules: List<CaptureRuleRecord> = emptyList(),
    private val raws: List<RawNotificationRecord> = emptyList(),
) : RuleStore {

    var clearCalls = 0
        private set

    override fun observeRules(): Flow<List<CaptureRuleRecord>> = flowOf(rules)

    override suspend fun getEnabledRules(): List<CaptureRuleRecord> = rules.filter { it.enabled }

    override suspend fun getEnabledRulesByPackage(packageName: String): List<CaptureRuleRecord> =
        rules.filter { it.enabled && it.packageName == packageName }

    override suspend fun getAllRules(): List<CaptureRuleRecord> = rules

    override suspend fun getRule(id: Long): CaptureRuleRecord? = rules.firstOrNull { it.id == id }

    override suspend fun saveRule(rule: CaptureRuleRecord): Long = error("unused")

    override suspend fun deleteRule(id: Long) = error("unused")

    override suspend fun countRulesBySource(sourceName: String): Int = error("unused")

    override fun observeCustomSources(): Flow<List<CustomSourceRecord>> = flowOf(emptyList())

    override suspend fun getCustomSources(): List<CustomSourceRecord> = emptyList()

    override suspend fun getCustomSource(id: Long): CustomSourceRecord? = error("unused")

    override suspend fun saveCustomSource(source: CustomSourceRecord): Long = error("unused")

    override suspend fun deleteCustomSource(id: Long) = error("unused")

    override suspend fun insertRawNotification(entry: RawNotificationRecord) = error("unused")

    override fun observeRecentRawNotifications(limit: Int): Flow<List<RawNotificationRecord>> =
        flowOf(raws.take(limit))

    override suspend fun trimRawNotifications(keep: Int) = error("unused")

    override suspend fun clearRawNotifications() {
        clearCalls++
    }
}

private class FakeDiagnosticsBackend(
    private val listener: Boolean = false,
    private val capture: Boolean = false,
) : RulesBackend {

    override suspend fun isNotificationListenerEnabled(): Boolean = listener

    override suspend fun isCaptureServiceEnabled(): Boolean = capture

    override suspend fun todayCount(sourceKey: String, bucket: String): Double = 0.0

    override suspend fun clearTodayCount(sourceKey: String, bucket: String) = Unit

    override suspend fun notifyRulesChanged() = Unit

    override suspend fun rescheduleReminders() = Unit

    override suspend fun selectableSources(): List<SourceRef> = emptyList()

    override suspend fun referenceCount(sourceKey: String): Int = 0
}

private class FakeDiagnosticsIpc : IpcDebugBackend {

    override val available: Boolean = true

    var writes = 0
        private set

    var queues = 0
        private set

    override suspend fun status(): List<String> = listOf("状态行")

    override suspend fun writeAndRead() {
        writes++
    }

    override suspend fun queueAndFlush() {
        queues++
    }
}
