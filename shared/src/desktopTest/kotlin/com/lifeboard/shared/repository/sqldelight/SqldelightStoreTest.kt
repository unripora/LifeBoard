package com.lifeboard.shared.repository.sqldelight

import com.lifeboard.core.model.DailyRecord
import com.lifeboard.core.model.MetricRecord
import com.lifeboard.core.model.RemindLevel
import com.lifeboard.core.model.StreakInfo
import com.lifeboard.core.model.TaskConfig
import com.lifeboard.core.model.TimeSource
import com.lifeboard.core.schedule.RepeatType
import com.lifeboard.core.schedule.ScheduleRule
import com.lifeboard.core.schedule.TimeWindow
import com.lifeboard.plugin.api.MetricBucket
import com.lifeboard.plugin.api.SourceRef
import com.lifeboard.shared.db.DatabaseDriverFactory
import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.db.openDatabase
import com.lifeboard.shared.repository.SourceKeys
import com.lifeboard.shared.repository.model.AppUsageRecord
import com.lifeboard.shared.repository.model.CustomSourceRecord
import com.lifeboard.shared.repository.model.DashboardCard
import com.lifeboard.shared.repository.model.DashboardTab
import kotlinx.coroutines.runBlocking
import java.io.File
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * M2-2.4 验收：SQLDelight Store 的行为与 Room 版等价。
 *
 * 这一层不比对 SQL 文本，而是**跑真实读写**，钉住那些「写错了不报错、
 * 只在特定数据下出错」的语义：
 *
 * - `save` 的 REPLACE 语义（传已存在 id 时整行替换）
 * - `deleteById` 的级联顺序（任务、记录、连击一起清）
 * - `insertCard` 的 IGNORE 语义（重复 id 返回 -1 且不覆盖）
 * - 外键 CASCADE（删页签带走卡片）
 * - 老数据回落（`windows` 为空串时用旧的单时段）
 * - 观测 Flow 能收到写入后的值
 */
class SqldelightStoreTest {

    private val dbFile = File.createTempFile("store-", ".db").apply { delete() }

    /** 测试里没有自建源，查找器恒定返回 null；内置源不需要它 */
    private val lookup = SourceKeys.CustomSourceLookup { null }

    private lateinit var db: LifeBoardDb

    private fun open(): LifeBoardDb {
        db = openDatabase(DatabaseDriverFactory(migrate = true), dbFile.absolutePath)
        return db
    }

    @AfterTest
    fun cleanup() {
        dbFile.delete()
    }

    private fun sampleTask(
        id: Long = 0L,
        title: String = "每日步数",
        enabled: Boolean = true,
        windows: List<TimeWindow> = listOf(TimeWindow(540, 570)),
    ) = TaskConfig(
        id = id,
        title = title,
        source = SourceRef.Builtin("SCREEN_TIME", "屏幕使用", MetricBucket.COUNT),
        metricBucket = MetricBucket.COUNT,
        threshold = 30.0,
        weight = 1.0,
        remindLevel = RemindLevel.WEAK,
        windowStartMinute = 540,
        windowEndMinute = 570,
        schedule = ScheduleRule(
            windows = windows,
            repeatType = RepeatType.DAILY,
        ),
        ruleId = 0L,
        enabled = enabled,
        timeSource = TimeSource.FOLLOW_RULE,
        doneRemindLevel = RemindLevel.NONE,
        doneToastEnabled = true,
        windowOffsetMinutes = 5,
    )

    // ---- TaskStore ----

    @Test
    fun 任务增删改查往返一致() = runBlocking {
        val store = SqldelightTaskStore(open(), lookup)

        val id = store.save(sampleTask())
        assertTrue(id > 0, "新增应返回自增 id，实际 $id")

        val loaded = assertNotNull(store.getById(id))
        assertEquals("每日步数", loaded.title)
        assertEquals(SourceRef.Builtin::class, loaded.source::class)
        assertEquals(1, loaded.schedule.windows.size)
        assertEquals(540, loaded.schedule.windows.first().startMinute)
        assertEquals(570, loaded.schedule.windows.first().endMinute)
        assertEquals(TimeSource.FOLLOW_RULE, loaded.timeSource)
    }

    @Test
    fun save用REPLACE语义整行替换() = runBlocking {
        val store = SqldelightTaskStore(open(), lookup)
        val id = store.save(sampleTask())

        // 同 id 再存一次，标题应变
        store.save(sampleTask(id = id, title = "改过的标题"))
        assertEquals("改过的标题", store.getById(id)?.title)
        assertEquals(1, store.getAll().size, "REPLACE 不应产生第二行")
    }

    @Test
    fun 未启用的任务不出现在getEnabled里() = runBlocking {
        val store = SqldelightTaskStore(open(), lookup)
        store.save(sampleTask(title = "启用", enabled = true))
        store.save(sampleTask(title = "停用", enabled = false))

        assertEquals(2, store.getAll().size)
        assertEquals(listOf("启用"), store.getEnabled().map { it.title })
    }

    @Test
    fun 删除任务同时清掉记录与连击() = runBlocking {
        val store = SqldelightTaskStore(open(), lookup)
        val id = store.save(sampleTask())
        store.saveRecord(
            DailyRecord(taskId = id, date = "2026-11-13", value = 1.0, completed = true, score = 10.0),
        )
        store.saveStreak(StreakInfo(taskId = id, currentStreak = 3, bestStreak = 5, lastDate = "2026-11-13"))

        assertNotNull(store.getRecord(id, "2026-11-13"))
        assertNotNull(store.getStreak(id))

        store.deleteById(id)

        assertNull(store.getById(id))
        assertNull(store.getRecord(id, "2026-11-13"), "任务删除后记录必须一起清，否则趋势页会读到孤儿行")
        assertNull(store.getStreak(id))
    }

    @Test
    fun 记录按日期与区间查询() = runBlocking {
        val store = SqldelightTaskStore(open(), lookup)
        val id = store.save(sampleTask())
        listOf("2026-11-11", "2026-11-12", "2026-11-13").forEach { d ->
            store.saveRecord(DailyRecord(taskId = id, date = d, value = 1.0, completed = true, score = 1.0))
        }

        assertEquals(1, store.getRecordsByDate("2026-11-12").size)
        val range = store.getRecordsInRange("2026-11-11", "2026-11-13")
        assertEquals(3, range.size)
        assertEquals("2026-11-11", range.first().date, "区间结果必须按日期升序")
    }

    @Test
    fun 记录同键重复写入是覆盖() = runBlocking {
        val store = SqldelightTaskStore(open(), lookup)
        val id = store.save(sampleTask())
        store.saveRecord(DailyRecord(taskId = id, date = "2026-11-13", value = 1.0, completed = false, score = 0.0))
        store.saveRecord(DailyRecord(taskId = id, date = "2026-11-13", value = 2.0, completed = true, score = 5.0))

        val row = assertNotNull(store.getRecord(id, "2026-11-13"))
        assertEquals(2.0, row.value)
        assertTrue(row.completed)
        assertEquals(1, store.getRecordsByDate("2026-11-13").size, "主键 (taskId,date) 应保证只有一行")
    }

    @Test
    fun countByRule按规则统计() = runBlocking {
        val store = SqldelightTaskStore(open(), lookup)
        store.save(sampleTask(title = "绑规则").copy(ruleId = 7L))
        store.save(sampleTask(title = "另一条").copy(ruleId = 7L))
        store.save(sampleTask(title = "不绑"))

        assertEquals(2, store.countByRule(7L))
        assertEquals(0, store.countByRule(99L))
    }

    // ---- 老数据回落 ----

    @Test
    fun windows为空串时回落到旧的单时段() = runBlocking {
        val database = open()
        // 直接写一行 windows = ''，模拟 v3 之前升级上来的任务
        database.taskQueries.insertTaskAuto(
            title = "老任务", sourceType = "SCREEN_TIME", metricBucket = "COUNT",
            threshold = 1.0, weight = 1.0, remindLevel = 0,
            windowStartMinute = 480, windowEndMinute = 600, enabled = 1,
            windows = "", startDate = "", endDate = "", repeatType = "DAILY",
            weekdayMask = "", anchorDay = 1, anchorMonth = 1, ruleId = 0,
            timeSource = "FOLLOW_RULE", doneRemindLevel = 0, doneToastEnabled = 1,
            windowOffsetMinutes = 5,
        )

        val store = SqldelightTaskStore(database, lookup)
        val task = assertNotNull(store.getAll().single())
        assertEquals(1, task.schedule.windows.size, "windows 空串必须回落到单时段，否则任务没有生效时段")
        assertEquals(480, task.schedule.windows.first().startMinute)
        assertEquals(600, task.schedule.windows.first().endMinute)
    }

    // ---- MetricStore ----

    @Test
    fun 指标写入与按源取区间() = runBlocking {
        val store = SqldelightMetricStore(open(), lookup)
        val ref = SourceRef.Builtin("SCREEN_TIME", "屏幕使用", MetricBucket.COUNT)

        store.saveMetric(MetricRecord(source = ref, date = "2026-11-12", value = 10.0))
        store.saveMetric(MetricRecord(source = ref, date = "2026-11-13", value = 20.0))

        assertEquals(1, store.getMetricsByDate("2026-11-13").size)
        val range = store.getSourceRange("SCREEN_TIME", "COUNT", "2026-11-01", "2026-11-30")
        assertEquals(2, range.size)
        assertEquals("2026-11-12", range.first().date)
    }

    @Test
    fun latestDate只按同一量纲找() = runBlocking {
        val store = SqldelightMetricStore(open(), lookup)
        val ref = SourceRef.Builtin("SCREEN_TIME", "屏幕使用", MetricBucket.COUNT)
        store.saveMetric(MetricRecord(source = ref, date = "2026-11-10", value = 1.0))
        store.saveMetric(MetricRecord(source = ref, date = "2026-11-13", value = 2.0))

        assertEquals(
            "2026-11-13",
            store.latestDateWithBucket("SCREEN_TIME", "COUNT", "2026-11-01", "2026-11-30"),
        )
        // 换个不存在的量纲不该拿到别的量纲的日期
        assertNull(store.latestDateWithBucket("SCREEN_TIME", "DURATION", "2026-11-01", "2026-11-30"))
    }

    @Test
    fun 分应用用量覆盖写入与汇总() = runBlocking {
        val store = SqldelightMetricStore(open(), lookup)
        store.saveAppUsage(
            listOf(
                AppUsageRecord(date = "2026-11-12", packageName = "com.a", minutes = 10.0, label = "A"),
                AppUsageRecord(date = "2026-11-13", packageName = "com.a", minutes = 5.0, label = "A"),
                AppUsageRecord(date = "2026-11-13", packageName = "com.b", minutes = 30.0, label = "B"),
            ),
        )
        // 同一天同一应用再写一次应覆盖
        store.saveAppUsage(
            listOf(AppUsageRecord(date = "2026-11-13", packageName = "com.b", minutes = 60.0, label = "B")),
        )

        assertEquals(1, store.getAppUsageByDate("2026-11-13").count { it.packageName == "com.b" })

        val sums = store.sumAppUsageInRange("2026-11-01", "2026-11-30")
        assertEquals(2, sums.size)
        // 按时长降序：B 60 > A 15
        assertEquals("com.b", sums.first().packageName)
        assertEquals(60.0, sums.first().minutes)
        assertEquals(15.0, sums.first { it.packageName == "com.a" }.minutes)
    }

    // ---- DashboardStore ----

    @Test
    fun 页签与卡片写入并按顺序读出() = runBlocking {
        val store = SqldelightDashboardStore(open())
        store.saveTab(DashboardTab(tabId = "t1", name = "面板", order = 0, isBuiltin = true))
        store.saveCard(
            DashboardCard(cardId = "c2", type = "TODO", order = 1, tabId = "t1"),
        )
        store.saveCard(
            DashboardCard(cardId = "c1", type = "SCORE", order = 0, tabId = "t1"),
        )

        assertEquals(1, store.getTabs().size)
        assertEquals(listOf("c1", "c2"), store.getCardsByTab("t1").map { it.cardId })
        assertEquals(2, store.countCards())
    }

    @Test
    fun insertCard成功返回0() = runBlocking {
        val store = SqldelightDashboardStore(open())
        store.saveTab(DashboardTab(tabId = "t1", name = "面板", order = 0))

        // 契约：成功返回 0，被 IGNORE 挡住才返回 -1。
        // ViewModel 用 >= 0 判成功，这里把返回值钉死，防止有人把成功改成别的正数
        val result = store.insertCard(
            DashboardCard(cardId = "c1", type = "TODO", order = 0, tabId = "t1"),
        )
        assertEquals(0L, result, "首次插入应返回 0")
        assertEquals(1, store.countCards())
    }

    @Test
    fun insertCard用IGNORE不覆盖已有卡() = runBlocking {
        val store = SqldelightDashboardStore(open())
        store.saveTab(DashboardTab(tabId = "t1", name = "面板", order = 0))
        store.saveCard(DashboardCard(cardId = "c1", type = "SCORE", order = 0, tabId = "t1"))

        // 同 id 再插一次：必须被忽略，原有卡不能被替换
        val result = store.insertCard(
            DashboardCard(cardId = "c1", type = "TODO", order = 9, tabId = "t1"),
        )
        assertEquals(-1L, result, "重复 id 插入应返回 -1")
        assertEquals("SCORE", store.getCardsByTab("t1").single().type, "已有卡不能被覆盖")
    }

    @Test
    fun 删除页签级联删掉卡片() = runBlocking {
        val store = SqldelightDashboardStore(open())
        store.saveTab(DashboardTab(tabId = "t1", name = "面板", order = 0))
        store.saveCard(DashboardCard(cardId = "c1", type = "SCORE", order = 0, tabId = "t1"))

        store.deleteTab("t1")

        assertEquals(0, store.getTabs().size)
        assertEquals(0, store.countCards(), "删页签必须带走卡片，否则留下永远不显示的孤儿数据")
    }

    @Test
    fun 卡片开关与移动页签() = runBlocking {
        val store = SqldelightDashboardStore(open())
        store.saveTab(DashboardTab(tabId = "t1", name = "A", order = 0))
        store.saveTab(DashboardTab(tabId = "t2", name = "B", order = 1))
        store.saveCard(DashboardCard(cardId = "c1", type = "SCORE", order = 0, tabId = "t1"))

        store.setCardEnabled("c1", false)
        assertEquals(false, store.getCardsByTab("t1").single().enabled)

        store.moveCardToTab("c1", "t2")
        assertEquals(0, store.getCardsByTab("t1").size)
        assertEquals(1, store.getCardsByTab("t2").size)
    }

    // ---- RuleStore ----

    @Test
    fun 规则写入返回自增id且可按包名查启用() = runBlocking {
        val store = SqldelightRuleStore(open())
        val id = store.saveRule(
            com.lifeboard.shared.repository.model.CaptureRuleRecord(
                packageName = "com.feishu",
                sourceName = "CUSTOM_1",
                enabled = true,
                createdAt = 1L,
            ),
        )
        assertTrue(id > 0, "新增规则应返回自增 id")

        assertEquals(1, store.getEnabledRulesByPackage("com.feishu").size)
        assertEquals(0, store.getEnabledRulesByPackage("com.other").size)
        assertEquals(1, store.countRulesBySource("CUSTOM_1"))
    }

    @Test
    fun 自建源写入返回自增id() = runBlocking {
        val store = SqldelightRuleStore(open())
        val id = store.saveCustomSource(CustomSourceRecord(displayName = "背单词", bucket = "COUNT"))
        assertTrue(id > 0)
        assertEquals("背单词", store.getCustomSource(id)?.displayName)
    }

    // ---- LogStore ----

    @Test
    fun 日志分页与裁剪() = runBlocking {
        val store = SqldelightLogStore(open())
        (1..5).forEach { i ->
            store.insertAppLog(
                com.lifeboard.shared.repository.model.AppLogRecord(
                    level = if (i % 2 == 0) "ERROR" else "INFO",
                    tag = "T$i",
                    location = "L$i",
                    message = "消息$i",
                    time = i.toLong(),
                ),
            )
        }

        assertEquals(5, store.countAppLogs())
        // 最新在前
        assertEquals("消息5", store.latestAppLogs(1).single().message)
        // 按级别过滤
        assertEquals(2, store.pageAppLogs("ERROR", "", 10, 0).size)
        // 按关键词过滤（匹配 message）
        assertEquals(1, store.pageAppLogs("", "消息3", 10, 0).size)

        store.trimAppLogs(2)
        assertEquals(2, store.countAppLogs())
    }

    // ---- PluginStore ----

    @Test
    fun 凭据存取与按插件清除() = runBlocking {
        val store = SqldelightPluginStore(open())
        store.saveCredential(
            com.lifeboard.shared.repository.model.PluginCredentialRecord(
                pluginId = "p1", slot = "access_token", cipherText = "cipher", updatedAt = 1L,
            ),
        )
        assertEquals("cipher", store.getCredential("p1", "access_token"))
        assertEquals(listOf("access_token"), store.getCredentialSlots("p1"))

        assertEquals(1, store.deleteCredentialsByPlugin("p1"))
        assertNull(store.getCredential("p1", "access_token"))
    }

    @Test
    fun 原始条目按天与指标整体替换() = runBlocking {
        val store = SqldelightPluginStore(open())
        fun row(metric: String, seq: Int) = com.lifeboard.shared.repository.model.PluginRawRecord(
            pluginId = "p1", date = "2026-11-13", metricKey = metric,
            timestamp = 1000L + seq, value = seq.toDouble(), detail = "", seq = seq,
        )
        store.insertRawRecords(listOf(row("STEPS", 0), row("STEPS", 1), row("SLEEP", 0)))

        assertEquals(3, store.getRawRecords("p1", "2026-11-01", "2026-11-30").size)

        // 只替换 STEPS：SLEEP 必须留着
        assertEquals(2, store.deleteRawRecords("p1", "2026-11-13", "STEPS"))
        store.insertRawRecords(listOf(row("STEPS", 0)))

        val after = store.getRawRecords("p1", "2026-11-01", "2026-11-30")
        assertEquals(2, after.size, "只替换指定指标，不能顺手删掉别的指标")
        assertTrue(after.any { it.metricKey == "SLEEP" })
        assertTrue(after.any { it.metricKey == "STEPS" })
    }

    @Test
    fun 查询痕迹去重且可清空() = runBlocking {
        val store = SqldelightPluginStore(open())
        store.recordMetricQueries("p1", "2026-11-13", listOf("STEPS", "SLEEP"))
        // 同一天重复记录同指标不应报冲突
        store.recordMetricQueries("p1", "2026-11-13", listOf("STEPS"))

        assertEquals(
            setOf("STEPS", "SLEEP"),
            store.getMetricQueries("p1", "2026-11-01", "2026-11-30").toSet(),
        )
        assertEquals("2026-11-13", store.earliestMetricQueryDate("p1"))

        assertEquals(2, store.clearAllMetricQueries())
    }

    @Test
    fun 卸载时按插件清空条目与痕迹() = runBlocking {
        val store = SqldelightPluginStore(open())
        fun row(pluginId: String, seq: Int) =
            com.lifeboard.shared.repository.model.PluginRawRecord(
                pluginId = pluginId, date = "2026-11-13", metricKey = "STEPS",
                timestamp = seq.toLong(), value = seq.toDouble(), seq = seq,
            )
        store.insertRawRecords(listOf(row("p1", 0), row("p1", 1), row("p2", 0)))
        store.recordMetricQueries("p1", "2026-11-13", listOf("STEPS"))
        store.recordMetricQueries("p2", "2026-11-13", listOf("STEPS"))

        assertEquals(2, store.deleteRawRecordsByPlugin("p1"))
        assertEquals(1, store.deleteMetricQueriesByPlugin("p1"))

        // 只清 p1：别的插件的数据一个字节都不能受影响
        assertTrue(store.getRawRecords("p1", "2026-11-01", "2026-11-30").isEmpty())
        assertEquals(1, store.getRawRecords("p2", "2026-11-01", "2026-11-30").size)
        assertTrue(store.getMetricQueries("p1", "2026-11-01", "2026-11-30").isEmpty())
        assertEquals(listOf("STEPS"), store.getMetricQueries("p2", "2026-11-01", "2026-11-30"))
    }

    @Test
    fun 清除插件数据删除已移除指标且保留相似插件源() = runBlocking {
        val database = open()
        val pluginStore = SqldelightPluginStore(database)
        val metricStore = SqldelightMetricStore(database, lookup)

        fun source(pluginId: String, metricKey: String) =
            SourceRef.Plugin(pluginId, metricKey, metricKey, MetricBucket.COUNT)
        fun metric(pluginId: String, metricKey: String) = MetricRecord(
            source = source(pluginId, metricKey), date = "2026-11-13", value = 1.0,
        )
        listOf(
            metric("p_1", "CURRENT"),
            metric("p_1", "REMOVED_FROM_MANIFEST"),
            metric("pX1", "CURRENT"), // `_` must not act as a LIKE wildcard
            metric("p_10", "CURRENT"), // the exact plugin prefix ends at `:`
        ).forEach { metricStore.saveMetric(it) }
        listOf("p_1" to "CURRENT", "p_1" to "REMOVED_FROM_MANIFEST", "pX1" to "CURRENT", "p_10" to "CURRENT")
            .forEach { (pluginId, metricKey) ->
                metricStore.saveSourceHealth(
                    com.lifeboard.core.model.SourceHealth(source(pluginId, metricKey), healthy = true),
                )
            }

        com.lifeboard.shared.repository.PluginDataPurger(
            pluginStore = pluginStore,
            metricStore = metricStore,
            clearCredentials = {},
            deleteDataDir = {},
        ).purge("p_1", listOf("CURRENT"))

        val expectedOtherKeys = setOf(
            SourceRef.pluginKey("pX1", "CURRENT"),
            SourceRef.pluginKey("p_10", "CURRENT"),
        )
        assertEquals(
            expectedOtherKeys,
            metricStore.getMetricsInRange("2026-11-13", "2026-11-13").map { it.source.key }.toSet(),
            "purge should delete every metric for p_1, including removed keys, and no similar IDs",
        )
        assertEquals(
            expectedOtherKeys,
            metricStore.getAllSourceHealth().map { it.source.key }.toSet(),
            "purge should delete every source_health row for p_1 without wildcard collisions",
        )
    }

    @Test
    fun 未加载插件也能按插件标识清除历史指标() = runBlocking {
        val database = open()
        val metrics = SqldelightMetricStore(database, lookup)
        val source = SourceRef.Plugin("offline.plugin", "OLD_KEY", "old", MetricBucket.COUNT)
        metrics.saveMetric(MetricRecord(source, "2026-11-13", 2.0))
        metrics.saveSourceHealth(com.lifeboard.core.model.SourceHealth(source, healthy = true))

        com.lifeboard.shared.repository.PluginDataPurger(
            SqldelightPluginStore(database), metrics, clearCredentials = {}, deleteDataDir = {},
        ).purge("offline.plugin", emptyList())

        assertTrue(metrics.getMetricsInRange("2026-11-13", "2026-11-13").isEmpty())
        assertTrue(metrics.getAllSourceHealth().isEmpty())
    }

    @Test
    fun 清除插件数据覆盖凭据历史与私有目录() = runBlocking {
        val db = open()
        val pluginStore = SqldelightPluginStore(db)
        val metricStore = SqldelightMetricStore(db, lookup)

        fun metricOf(pluginId: String, value: Double) = MetricRecord(
            source = SourceRef.Plugin(pluginId, "STEPS", "步数", MetricBucket.COUNT),
            date = "2026-11-13",
            value = value,
        )
        metricStore.saveMetric(metricOf("p1", 1000.0))
        metricStore.saveMetric(metricOf("p2", 500.0))
        metricStore.saveMetricMeta(
            com.lifeboard.shared.repository.model.MetricMeta(
                sourceType = SourceRef.pluginKey("p1", "STEPS"),
                pluginId = "p1", metricKey = "STEPS",
                displayName = "步数", unit = "步", bucket = MetricBucket.COUNT.name,
            ),
        )
        metricStore.saveSourceHealth(
            com.lifeboard.core.model.SourceHealth(
                source = SourceRef.Plugin("p1", "STEPS", "步数", MetricBucket.COUNT),
                healthy = true,
            ),
        )
        pluginStore.saveCredential(
            com.lifeboard.shared.repository.model.PluginCredentialRecord(
                pluginId = "p1", slot = "account", cipherText = "cipher", updatedAt = 1L,
            ),
        )
        pluginStore.insertRawRecords(
            listOf(
                com.lifeboard.shared.repository.model.PluginRawRecord(
                    pluginId = "p1", date = "2026-11-13", metricKey = "STEPS",
                    timestamp = 1L, value = 1.0,
                ),
            ),
        )
        pluginStore.recordMetricQueries("p1", "2026-11-13", listOf("STEPS"))

        var deletedDir: String? = null
        com.lifeboard.shared.repository.PluginDataPurger(
            pluginStore = pluginStore,
            metricStore = metricStore,
            clearCredentials = { id -> pluginStore.deleteCredentialsByPlugin(id) },
            deleteDataDir = { deletedDir = it },
        ).purge("p1", listOf("STEPS"))

        assertEquals("p1", deletedDir)
        assertNull(pluginStore.getCredential("p1", "account"))
        assertTrue(pluginStore.getRawRecords("p1", "2026-11-01", "2026-11-30").isEmpty())
        assertTrue(pluginStore.getMetricQueries("p1", "2026-11-01", "2026-11-30").isEmpty())
        assertNull(metricStore.getMetricMeta(SourceRef.pluginKey("p1", "STEPS")))

        // 历史指标：p1 清空，p2 保留
        val rows = metricStore.getMetricsInRange("2026-11-01", "2026-11-30")
        assertTrue(rows.none { it.source.key == SourceRef.pluginKey("p1", "STEPS") })
        assertTrue(rows.any { it.source.key == SourceRef.pluginKey("p2", "STEPS") })
    }

    // ---- 多账号实例（M1） ----

    @Test
    fun 同一sourceKey的两个实例指标互不覆盖() = runBlocking {
        val db = open()
        val store = SqldelightMetricStore(db, lookup)
        val source = SourceRef.Plugin("p1", "STEPS", "步数", MetricBucket.COUNT)
        val another = "inst_000000000001"

        store.saveMetric(MetricRecord(source, "2026-11-13", 1000.0))
        store.saveMetric(MetricRecord(source, "2026-11-13", 2000.0, instanceId = another))

        assertEquals(1000.0, store.getMetric(source.key, "2026-11-13", "COUNT")?.value)
        assertEquals(2000.0, store.getMetric(source.key, "2026-11-13", "COUNT", another)?.value)

        // 区间查询同样按实例隔离：不传实例只看默认账号
        assertEquals(1, store.getSourceRange(source.key, "COUNT", "2026-11-01", "2026-11-30").size)
        assertEquals(
            1,
            store.getSourceRange(source.key, "COUNT", "2026-11-01", "2026-11-30", another).size,
        )
        assertEquals(
            "2026-11-13",
            store.latestDateWithBucket(source.key, "COUNT", "2026-11-01", "2026-11-30", another),
        )

        // 累加只命中指定实例
        store.incrementMetric(source.key, "2026-11-14", "COUNT", 3.0, another)
        assertEquals(3.0, store.getMetric(source.key, "2026-11-14", "COUNT", another)?.value)
        assertNull(store.getMetric(source.key, "2026-11-14", "COUNT"))
    }

    @Test
    fun 健康度按实例分别保存() = runBlocking {
        val db = open()
        val store = SqldelightMetricStore(db, lookup)
        val source = SourceRef.Plugin("p1", "STEPS", "步数", MetricBucket.COUNT)
        val another = "inst_000000000002"

        store.saveSourceHealth(com.lifeboard.core.model.SourceHealth(source, healthy = true))
        store.saveSourceHealth(
            com.lifeboard.core.model.SourceHealth(
                source = source,
                healthy = false,
                message = "登录失效",
                instanceId = another,
            ),
        )

        val all = store.getAllSourceHealth()
        assertEquals(2, all.size)
        assertTrue(all.single { it.instanceId == "" }.healthy)
        assertEquals("登录失效", all.single { it.instanceId == another }.message)
    }

    @Test
    fun 凭据原始条目与查询痕迹按实例隔离() = runBlocking {
        val db = open()
        val store = SqldelightPluginStore(db)
        val another = "inst_000000000003"

        store.saveCredential(
            com.lifeboard.shared.repository.model.PluginCredentialRecord(
                pluginId = "p1", slot = "account", cipherText = "default",
            ),
        )
        store.saveCredential(
            com.lifeboard.shared.repository.model.PluginCredentialRecord(
                pluginId = "p1", slot = "account", cipherText = "second", instanceId = another,
            ),
        )
        assertEquals("default", store.getCredential("p1", "account"))
        assertEquals("second", store.getCredential("p1", "account", another))

        fun raw(value: Double, instanceId: String) =
            com.lifeboard.shared.repository.model.PluginRawRecord(
                pluginId = "p1", date = "2026-11-13", metricKey = "STEPS",
                timestamp = 1L, value = value, instanceId = instanceId,
            )
        store.insertRawRecords(listOf(raw(1.0, ""), raw(2.0, another)))
        assertEquals(1, store.getRawRecords("p1", "2026-11-01", "2026-11-30").size)
        assertEquals(1, store.getRawRecords("p1", "2026-11-01", "2026-11-30", another).size)

        store.recordMetricQueries("p1", "2026-11-13", listOf("STEPS", "SLEEP"), another)
        assertEquals(emptyList(), store.getMetricQueries("p1", "2026-11-01", "2026-11-30"))
        assertEquals(
            listOf("SLEEP", "STEPS"),
            store.getMetricQueries("p1", "2026-11-01", "2026-11-30", another).sorted(),
        )
    }

    @Test
    fun 清理单实例不影响其他实例与历史指标() = runBlocking {
        val db = open()
        val pluginStore = SqldelightPluginStore(db)
        val metricStore = SqldelightMetricStore(db, lookup)
        val source = SourceRef.Plugin("p1", "STEPS", "步数", MetricBucket.COUNT)
        val keep = "inst_000000000004"
        val drop = "inst_000000000005"

        metricStore.saveMetric(MetricRecord(source, "2026-11-13", 1.0, instanceId = keep))
        metricStore.saveMetric(MetricRecord(source, "2026-11-13", 2.0, instanceId = drop))
        metricStore.saveSourceHealth(
            com.lifeboard.core.model.SourceHealth(source, healthy = true, instanceId = drop),
        )
        pluginStore.saveCredential(
            com.lifeboard.shared.repository.model.PluginCredentialRecord(
                pluginId = "p1", slot = "account", cipherText = "cipher", instanceId = drop,
            ),
        )
        pluginStore.insertRawRecords(
            listOf(
                com.lifeboard.shared.repository.model.PluginRawRecord(
                    pluginId = "p1", date = "2026-11-13", metricKey = "STEPS",
                    timestamp = 1L, value = 1.0, instanceId = drop,
                ),
            ),
        )
        pluginStore.recordMetricQueries("p1", "2026-11-13", listOf("STEPS"), drop)

        com.lifeboard.shared.repository.PluginDataPurger(
            pluginStore = pluginStore,
            metricStore = metricStore,
            clearCredentials = { id -> pluginStore.deleteCredentialsByPlugin(id) },
            deleteDataDir = {},
        ).purgeInstance("p1", drop)

        // 被删实例：指标、健康度、凭据、条目与痕迹都清空
        assertTrue(
            metricStore.getSourceRange(source.key, "COUNT", "2026-11-01", "2026-11-30", drop).isEmpty(),
        )
        assertTrue(metricStore.getAllSourceHealth().isEmpty())
        assertNull(pluginStore.getCredential("p1", "account", drop))
        assertTrue(pluginStore.getRawRecords("p1", "2026-11-01", "2026-11-30", drop).isEmpty())
        assertTrue(pluginStore.getMetricQueries("p1", "2026-11-01", "2026-11-30", drop).isEmpty())

        // 另一个实例原样保留
        assertEquals(
            1.0,
            metricStore.getMetric(source.key, "2026-11-13", "COUNT", keep)?.value,
        )
    }
}
