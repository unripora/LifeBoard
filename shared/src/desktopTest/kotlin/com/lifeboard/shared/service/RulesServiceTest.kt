package com.lifeboard.shared.service

import com.lifeboard.plugin.api.SourceRef
import com.lifeboard.shared.platform.AppCatalog
import com.lifeboard.shared.platform.RulesBackend
import com.lifeboard.shared.repository.RuleStore
import com.lifeboard.shared.repository.model.CaptureRuleRecord
import com.lifeboard.shared.repository.model.CustomSourceRecord
import com.lifeboard.shared.repository.model.RawNotificationRecord
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * `RulesService` 的分组、计数与保存口径（S3）。
 *
 * 用内存假实现而不是真库：这一层只做「聚合 + 校验 + 落库调用」，
 * 用真库会把测试变成 SQLDelight 的迁移回归，定位问题时噪声很大。
 */
class RulesServiceTest {

    @Test
    fun `规则页按应用分组并带上今日计数`() = runBlocking {
        val store = MutableRuleStore(
            listOf(
                rule(id = 1, pkg = "com.a", source = "MANUAL", bucket = "COUNT", enabled = true),
                rule(id = 2, pkg = "com.a", source = "MANUAL", bucket = "COUNT", enabled = false),
                rule(id = 3, pkg = "com.b", source = "MANUAL", bucket = "COUNT", enabled = true),
            ),
        )
        val backend = FakeRulesBackend(
            sources = listOf(SourceRef.Builtin("MANUAL", "手动打卡", com.lifeboard.plugin.api.MetricBucket.FLAG)),
            counts = mapOf(("MANUAL" to "COUNT") to 4.0),
            listener = true,
            capture = false,
        )
        val service = RulesService(store, backend, FakeAppCatalog(mapOf("com.a" to "应用A")))

        val page = service.page()

        assertEquals(3, page.ruleCount)
        assertEquals(2, page.enabledCount)
        assertTrue(page.listenerEnabled)
        assertFalse(page.captureEnabled)
        assertEquals(1, page.sources.size)
        assertEquals(listOf("com.a", "com.b"), page.groups.map { it.packageName })
        val groupA = page.groups.first()
        assertEquals("应用A", groupA.appLabel)
        assertEquals(8.0, groupA.todayTotal)
        assertEquals(2, groupA.rules.size)
        assertEquals(4.0, groupA.rules.first().todayCount)
        // com.b 没配应用名，回落到标识符
        assertEquals("com.b", page.groups.last().appLabel)
    }

    @Test
    fun `保存时校验必填项并把时段写进记录`() = runBlocking {
        val store = MutableRuleStore(emptyList())
        val service = RulesService(store, FakeRulesBackend(), FakeAppCatalog(emptyMap()))

        val blank = service.save(
            RuleSaveRequestDto(packageName = "", sourceKey = "MANUAL"),
        )
        assertFalse(blank.ok)
        assertNotNull(blank.message)

        val result = service.save(
            RuleSaveRequestDto(
                packageName = "com.a",
                sourceKey = "MANUAL",
                bucket = "COUNT",
                windows = listOf(WindowDto(540, 1080)),
                repeatType = "CUSTOM_WEEKDAYS",
                weekdays = listOf(1, 3, 5),
            ),
        )
        assertTrue(result.ok)
        assertNotNull(result.ruleId)
        val saved = store.rules.first { it.id == result.ruleId }
        assertEquals("540-1080", saved.windows)
        assertEquals("1,3,5", saved.weekdayMask)
        assertEquals("CUSTOM_WEEKDAYS", saved.repeatType)
        assertEquals(540, saved.windowStartMinute)
    }

    @Test
    fun `编辑不存在的规则返回空草稿并给出提示`() = runBlocking {
        val service = RulesService(
            MutableRuleStore(emptyList()),
            FakeRulesBackend(),
            FakeAppCatalog(mapOf("com.a" to "应用A")),
        )

        val draft = service.edit(ruleId = 99)

        assertEquals(0L, draft.id)
        assertNotNull(draft.warning)
        assertEquals("com.a", service.edit(ruleId = 0, packageName = "com.a").packageName)
    }
}

private fun rule(
    id: Long,
    pkg: String,
    source: String,
    bucket: String,
    enabled: Boolean,
) = CaptureRuleRecord(
    id = id,
    packageName = pkg,
    sourceName = source,
    bucketName = bucket,
    enabled = enabled,
)

/** 内存规则仓库：只实现服务用到的读写 */
private class MutableRuleStore(initial: List<CaptureRuleRecord>) : RuleStore {
    val rules = initial.toMutableList()
    private var nextId = 100L
    private val ruleFlow = MutableStateFlow(initial)
    private val customFlow = MutableStateFlow<List<CustomSourceRecord>>(emptyList())

    override fun observeRules(): Flow<List<CaptureRuleRecord>> = ruleFlow

    override suspend fun getEnabledRules(): List<CaptureRuleRecord> = rules.filter { it.enabled }

    override suspend fun getEnabledRulesByPackage(packageName: String): List<CaptureRuleRecord> =
        rules.filter { it.packageName == packageName && it.enabled }

    override suspend fun getAllRules(): List<CaptureRuleRecord> = rules.toList()

    override suspend fun getRule(id: Long): CaptureRuleRecord? = rules.firstOrNull { it.id == id }

    override suspend fun saveRule(rule: CaptureRuleRecord): Long {
        val id = if (rule.id == 0L) nextId++ else rule.id
        rules.removeAll { it.id == id }
        rules += rule.copy(id = id)
        ruleFlow.value = rules.toList()
        return id
    }

    override suspend fun deleteRule(id: Long) {
        rules.removeAll { it.id == id }
        ruleFlow.value = rules.toList()
    }

    override suspend fun countRulesBySource(sourceName: String): Int =
        rules.count { it.sourceName == sourceName }

    override fun observeCustomSources(): Flow<List<CustomSourceRecord>> = customFlow

    override suspend fun getCustomSources(): List<CustomSourceRecord> = customFlow.value

    override suspend fun getCustomSource(id: Long): CustomSourceRecord? =
        customFlow.value.firstOrNull { it.id == id }

    override suspend fun saveCustomSource(source: CustomSourceRecord): Long {
        val id = if (source.id == 0L) nextId++ else source.id
        customFlow.value = customFlow.value.filterNot { it.id == id } + source.copy(id = id)
        return id
    }

    override suspend fun deleteCustomSource(id: Long) {
        customFlow.value = customFlow.value.filterNot { it.id == id }
    }

    override suspend fun insertRawNotification(entry: RawNotificationRecord) = Unit

    override fun observeRecentRawNotifications(limit: Int): Flow<List<RawNotificationRecord>> =
        flowOf(emptyList())

    override suspend fun trimRawNotifications(keep: Int) = Unit

    override suspend fun clearRawNotifications() = Unit
}

private class FakeRulesBackend(
    private val sources: List<SourceRef> = emptyList(),
    private val counts: Map<Pair<String, String>, Double> = emptyMap(),
    private val listener: Boolean = false,
    private val capture: Boolean = false,
) : RulesBackend {

    override suspend fun isNotificationListenerEnabled(): Boolean = listener

    override suspend fun isCaptureServiceEnabled(): Boolean = capture

    override suspend fun todayCount(sourceKey: String, bucket: String): Double =
        counts[sourceKey to bucket] ?: 0.0

    override suspend fun clearTodayCount(sourceKey: String, bucket: String) = Unit

    override suspend fun notifyRulesChanged() = Unit

    override suspend fun rescheduleReminders() = Unit

    override suspend fun selectableSources(): List<SourceRef> = sources

    override suspend fun referenceCount(sourceKey: String): Int = 0
}

private class FakeAppCatalog(private val labels: Map<String, String>) : AppCatalog {

    override suspend fun list(): List<AppCatalog.AppEntry> =
        labels.map { (key, label) -> AppCatalog.AppEntry(key = key, label = label, detail = key) }

    override suspend fun icon(key: String): ByteArray? = null

    override suspend fun label(key: String): String = labels[key] ?: key
}
