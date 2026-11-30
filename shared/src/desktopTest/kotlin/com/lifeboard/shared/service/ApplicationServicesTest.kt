package com.lifeboard.shared.service

import com.lifeboard.core.model.MetricRecord
import com.lifeboard.core.model.SourceType
import com.lifeboard.core.model.builtinRef
import com.lifeboard.core.util.Dates
import com.lifeboard.plugin.api.ActionResult
import com.lifeboard.plugin.api.ColumnNode
import com.lifeboard.plugin.api.MetricBucket
import com.lifeboard.plugin.api.SourceRef
import com.lifeboard.plugin.api.WidgetSize
import com.lifeboard.shared.dashboard.BuiltinSeries
import com.lifeboard.shared.dashboard.ChartCardConfig
import com.lifeboard.shared.dashboard.ChartConfigCodec
import com.lifeboard.shared.dashboard.ChartSeriesConfig
import com.lifeboard.shared.dashboard.ChartType
import com.lifeboard.shared.dashboard.PluginWidgetCodec
import com.lifeboard.shared.dashboard.PluginWidgetConfig
import com.lifeboard.shared.platform.PluginSummary
import com.lifeboard.shared.platform.PluginWidgetEntry
import com.lifeboard.shared.repository.model.CaptureRuleRecord
import com.lifeboard.shared.repository.model.DashboardCard
import com.lifeboard.shared.repository.model.DashboardTab
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Application Service 层（M-pre）的单测。
 *
 * 断言的是「桥接口径」而不是实现细节：字段是否原样带出、未设置键是否为 null、
 * 卡片是否按页签分组并按 order 升序。这些正是 M1 桥接最容易漂移的地方。
 */
class ApplicationServicesTest {

    private fun services(
        settings: FakeSettings = FakeSettings(),
        dashboard: FakeDashboardStore = FakeDashboardStore(),
        plugins: FakePluginHost = FakePluginHost(),
        panelScope: FakePanelScope? = null,
        widgets: FakeWidgetsBackend? = null,
    ) = ApplicationServices(
        settings,
        FakeAppInfo(),
        dashboard,
        plugins,
        panelScope,
        widgets = widgets,
    )

    @Test
    fun `app info 原样映射到 dto`() {
        val dto = services().appInfo()

        assertEquals("com.lifeboard.app", dto.packageId)
        assertEquals("1.2.3", dto.versionName)
        assertEquals("LifeBoard", dto.appLabel)
        assertEquals(42L, dto.buildNumber)
        assertEquals("Windows 11 10.0", dto.osDescription)
        assertEquals("Desktop", dto.deviceDescription)
        assertEquals("Windows 10", dto.minPlatform)
        assertEquals("Windows 11", dto.targetPlatform)
        assertEquals("2026-11-28 09:00:00", dto.updatedAt)
    }

    @Test
    fun `settings 未设置返回 null 读写往返一致`() {
        val settings = FakeSettings()
        val service = services(settings = settings)

        assertNull(service.getSetting("theme_mode"))

        service.setSetting("theme_mode", "DARK")
        assertEquals("DARK", service.getSetting("theme_mode"))
        assertEquals("DARK", settings.map["theme_mode"])
    }

    @Test
    fun `panel list 按页签分组且卡片按 order 升序`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(
                DashboardTab(tabId = "builtin_panel", name = "面板", order = 0, isBuiltin = true),
                DashboardTab(tabId = "user_tab", name = "自建", order = 1, isBuiltin = false),
            )
            cards["builtin_panel"] = listOf(
                DashboardCard(cardId = "b", type = "SCORE", order = 2, tabId = "builtin_panel"),
                DashboardCard(cardId = "a", type = "TODO", order = 1, tabId = "builtin_panel"),
            )
            cards["user_tab"] = emptyList()
        }

        val result = services(dashboard = dashboard).panelList()

        assertEquals(2, result.tabs.size)
        // 内置页签带路由，用户页签没有
        assertEquals("panel", result.tabs[0].route)
        assertNull(result.tabs[1].route)
        // 卡片按 order 升序：a(1) 在 b(2) 前
        assertEquals(listOf("a", "b"), result.cardsByTab.getValue("builtin_panel").map { it.cardId })
        assertTrue(result.cardsByTab.getValue("user_tab").isEmpty())
    }

    @Test
    fun `页签创建校验名字并追加到末尾`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(
                DashboardTab(tabId = "builtin_panel", name = "面板", order = 0, isBuiltin = true),
            )
        }
        val service = services(dashboard = dashboard)

        // 首尾空白会被去掉；空名与超长名整条放弃
        assertNull(service.createTab("   "))
        assertNull(service.createTab("x".repeat(21)))

        val id = service.createTab("  学习  ")
        assertNotNull(id)
        val created = dashboard.tabs.first { it.tabId == id }
        assertEquals("学习", created.name)
        assertEquals(1, created.order)
        assertTrue(!created.isBuiltin)
    }

    @Test
    fun `页签改名与显隐写库且拒绝不存在的页签`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(
                DashboardTab(tabId = "user_1", name = "旧名", order = 0),
            )
        }
        val service = services(dashboard = dashboard)

        assertTrue(service.renameTab("user_1", "新名"))
        assertEquals("新名", dashboard.tabs.single().name)
        assertTrue(!service.renameTab("user_1", " "))
        assertTrue(!service.renameTab("missing", "任意"))

        assertTrue(service.setTabEnabled("user_1", false))
        assertTrue(!dashboard.tabs.single().enabled)
        assertTrue(!service.setTabEnabled("missing", true))
    }

    @Test
    fun `内置页签不能删除而用户页签连同卡片删除`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(
                DashboardTab(tabId = "builtin_panel", name = "面板", order = 0, isBuiltin = true),
                DashboardTab(tabId = "user_1", name = "自建", order = 1),
            )
            cards["user_1"] = listOf(
                DashboardCard(cardId = "c1", type = "TODO", order = 0, tabId = "user_1"),
            )
        }
        val service = services(dashboard = dashboard)

        assertTrue(!service.deleteTab("builtin_panel"))
        assertTrue(service.deleteTab("user_1"))
        assertEquals(listOf("builtin_panel"), dashboard.tabs.map { it.tabId })
        assertTrue(dashboard.cards["user_1"] == null)
    }

    @Test
    fun `页签移动重写 order`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(
                DashboardTab(tabId = "a", name = "A", order = 0),
                DashboardTab(tabId = "b", name = "B", order = 1),
                DashboardTab(tabId = "c", name = "C", order = 2),
            )
        }
        val service = services(dashboard = dashboard)

        assertTrue(service.moveTab("c", 0))
        assertEquals(listOf("c", "a", "b"), dashboard.tabs.map { it.tabId })
        assertEquals(listOf(0, 1, 2), dashboard.tabs.map { it.order })
        assertTrue(!service.moveTab("missing", 0))
    }

    @Test
    fun `面板读数在未装配面板后端时标记不可用`() = runBlocking {
        val overview = services().panelOverview("builtin_panel")

        assertTrue(!overview.available)
        assertEquals(0, overview.rows.size)
        assertEquals(0, overview.weekScores.size)
        assertTrue(overview.metrics.isEmpty())
    }

    @Test
    fun `指标源在未装配面板后端时为空`() = runBlocking {
        assertTrue(services().metricSources().isEmpty())
    }

    @Test
    fun `添加卡片校验页签类型数据源与重复`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(
                DashboardTab(tabId = "user_1", name = "自建", order = 0),
                DashboardTab(tabId = "builtin_rules", name = "规则", order = 1, isBuiltin = true),
            )
            cards["user_1"] = listOf(
                DashboardCard(cardId = "c1", type = "TODO", order = 0, tabId = "user_1"),
            )
        }
        val service = services(dashboard = dashboard)

        // 重复类型被拒，且带回原因
        val duplicate = service.addCard("user_1", "TODO")
        assertTrue(!duplicate.ok)
        assertNotNull(duplicate.message)

        // 指标卡缺数据源；图表/插件卡尚未接入
        assertTrue(!service.addCard("user_1", "METRIC").ok)
        assertTrue(!service.addCard("user_1", "CHART").ok)
        assertTrue(!service.addCard("user_1", "PLUGIN_WIDGET").ok)
        // 未知类型
        assertTrue(!service.addCard("user_1", "NOT_A_TYPE").ok)
        // 内置整页页签不能放卡
        assertTrue(!service.addCard("builtin_rules", "TODO").ok)

        // 成功：追加到末尾，非指标卡不保存绑定
        val added = service.addCard("user_1", "WEEK")
        assertTrue(added.ok)
        val week = dashboard.cards.getValue("user_1").first { it.type == "WEEK" }
        assertEquals(1, week.order)
        assertNull(week.sourceKey)
        assertNull(week.metricKey)

        // 指标卡带源可加，且绑定落库
        val metric = service.addCard("user_1", "METRIC", sourceKey = "BUILTIN_MANUAL")
        assertTrue(metric.ok)
        val metricRow = dashboard.cards.getValue("user_1").first { it.type == "METRIC" }
        assertEquals("BUILTIN_MANUAL", metricRow.sourceKey)
        assertEquals(2, metricRow.order)
    }

    @Test
    fun `删除卡片后压紧 order`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(DashboardTab(tabId = "user_1", name = "自建", order = 0))
            cards["user_1"] = listOf(
                DashboardCard(cardId = "a", type = "SCORE", order = 0, tabId = "user_1"),
                DashboardCard(cardId = "b", type = "TODO", order = 1, tabId = "user_1"),
                DashboardCard(cardId = "c", type = "WEEK", order = 2, tabId = "user_1"),
            )
        }
        val service = services(dashboard = dashboard)

        assertTrue(service.deleteCard("user_1", "a"))
        assertEquals(listOf("b", "c"), dashboard.cards.getValue("user_1").map { it.cardId })
        assertEquals(listOf(0, 1), dashboard.cards.getValue("user_1").map { it.order })
        assertTrue(!service.deleteCard("user_1", "missing"))
    }

    @Test
    fun `卡片排序与显隐写库`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(DashboardTab(tabId = "user_1", name = "自建", order = 0))
            cards["user_1"] = listOf(
                DashboardCard(cardId = "a", type = "SCORE", order = 0, tabId = "user_1"),
                DashboardCard(cardId = "b", type = "TODO", order = 1, tabId = "user_1"),
                DashboardCard(cardId = "c", type = "WEEK", order = 2, tabId = "user_1"),
            )
        }
        val service = services(dashboard = dashboard)

        // 末位移到首位，整体重写 order
        assertTrue(service.moveCard("user_1", "c", 0))
        assertEquals(listOf("c", "a", "b"), dashboard.cards.getValue("user_1").map { it.cardId })
        assertEquals(listOf(0, 1, 2), dashboard.cards.getValue("user_1").map { it.order })
        assertTrue(!service.moveCard("user_1", "missing", 0))

        // 显隐只改 enabled，不动 order
        assertTrue(service.setCardEnabled("a", false))
        val a = dashboard.cards.getValue("user_1").first { it.cardId == "a" }
        assertTrue(!a.enabled)
        assertEquals(1, a.order)
        assertTrue(!service.setCardEnabled("missing", true))
    }

    @Test
    fun `跨页签移动判重并压紧源页签`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(
                DashboardTab(tabId = "user_1", name = "一", order = 0),
                DashboardTab(tabId = "user_2", name = "二", order = 1),
            )
            cards["user_1"] = listOf(
                DashboardCard(cardId = "score", type = "SCORE", order = 0, tabId = "user_1"),
                DashboardCard(cardId = "todo", type = "TODO", order = 1, tabId = "user_1"),
            )
            cards["user_2"] = listOf(
                DashboardCard(cardId = "week", type = "WEEK", order = 0, tabId = "user_2"),
                DashboardCard(cardId = "todo2", type = "TODO", order = 1, tabId = "user_2"),
            )
        }
        val service = services(dashboard = dashboard)

        // 目标页签已有 TODO，拒绝搬运
        assertTrue(!service.moveCardToTab("todo", "user_1", "user_2"))

        // 搬运成功：目标末尾、源页签 order 压紧
        assertTrue(service.moveCardToTab("score", "user_1", "user_2"))
        assertEquals(listOf("week", "todo2", "score"), dashboard.cards.getValue("user_2").map { it.cardId })
        assertEquals(2, dashboard.cards.getValue("user_2").first { it.cardId == "score" }.order)
        assertEquals(listOf("todo"), dashboard.cards.getValue("user_1").map { it.cardId })
        assertEquals(0, dashboard.cards.getValue("user_1").single().order)
        // 原页签不存在 / 目标不是卡片页签
        assertTrue(!service.moveCardToTab("todo", "user_1", "builtin_rules"))
    }

    @Test
    fun `卡片配置只覆盖配置字段`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(DashboardTab(tabId = "user_1", name = "自建", order = 0))
            cards["user_1"] = listOf(
                DashboardCard(cardId = "a", type = "TODO", order = 0, tabId = "user_1"),
            )
        }
        val service = services(dashboard = dashboard)

        assertTrue(service.updateCardConfig("user_1", "a", """{"version":1}"""))
        val row = dashboard.cards.getValue("user_1").single()
        assertEquals("""{"version":1}""", row.configJson)
        assertEquals(0, row.order)
        assertTrue(!service.updateCardConfig("user_1", "missing", "{}"))
    }

    @Test
    fun `新建任务取默认值且保存后可读回`() = runBlocking {
        val scope = FakePanelScope()
        val service = services(panelScope = scope)

        val dto = service.taskGet(0)
        assertNotNull(dto)
        assertEquals(0L, dto.id)
        assertEquals("SCREEN_TIME", dto.sourceKey)
        assertEquals("DURATION_MINUTES", dto.bucket)

        val saved = service.taskSave(dto.copy(title = " 读书 ", weight = 2.0))
        assertTrue(saved.ok)
        val id = assertNotNull(saved.taskId)

        val loaded = assertNotNull(service.taskGet(id))
        assertEquals("读书", loaded.title)
        assertEquals(2.0, loaded.weight)
        assertEquals(30.0, loaded.threshold)
        // 默认时段 00:00–23:30 往返一致
        assertEquals(0, loaded.schedule.windows.first().startMinute)
        assertEquals(23 * 60 + 30, loaded.schedule.windows.first().endMinute)
        assertEquals("DAILY", loaded.schedule.repeatType)
        // 保存后通知平台侧重排闹钟
        assertEquals(listOf(id), scope.savedTaskIds)
    }

    @Test
    fun `任务保存校验文案与 Compose 一致`() = runBlocking {
        val service = services(panelScope = FakePanelScope())
        val base = assertNotNull(service.taskGet(0))

        assertEquals("任务名称不能为空", service.taskSave(base.copy(title = " ")).message)
        assertEquals("阈值需为大于 0 的数字", service.taskSave(base.copy(title = "读", threshold = 0.0)).message)
        assertEquals("权重需为大于 0 的数字", service.taskSave(base.copy(title = "读", weight = 0.0)).message)
        assertEquals(
            "检测时段结束必须晚于开始",
            service.taskSave(
                base.copy(
                    title = "读",
                    schedule = base.schedule.copy(
                        windows = listOf(com.lifeboard.shared.service.WindowDto(600, 600)),
                    ),
                ),
            ).message,
        )
    }

    @Test
    fun `已有采集数据时手动完成被拒绝`() = runBlocking {
        val scope = FakePanelScope()
        val service = services(panelScope = scope)
        val id = assertNotNull(service.taskSave(assertNotNull(service.taskGet(0)).copy(title = "读书")).taskId)

        // 采集器当天已写入 10 分钟：达成与否应由判定器决定，不能人工覆盖
        scope.metricStore.metrics.add(
            MetricRecord(builtinRef(SourceType.SCREEN_TIME), Dates.todayString(), 10.0),
        )
        val rejected = service.taskMarkDone(id)
        assertTrue(!rejected.ok)
        assertEquals("今天已经采集到数据，不能手动完成", rejected.message)
        assertNull(scope.taskStore.getRecord(id, Dates.todayString()))

        // 没有采集值时补一条手动记录
        scope.metricStore.metrics.clear()
        assertTrue(service.taskMarkDone(id).ok)
        assertEquals(true, scope.taskStore.getRecord(id, Dates.todayString())?.completed)

        // 任务不存在
        assertEquals("任务不存在", service.taskMarkDone(999L).message)
    }

    @Test
    fun `任务停用与删除写库并联动平台`() = runBlocking {
        val scope = FakePanelScope()
        val service = services(panelScope = scope)
        val id = assertNotNull(service.taskSave(assertNotNull(service.taskGet(0)).copy(title = "读书")).taskId)

        assertTrue(service.taskSetEnabled(id, false))
        assertEquals(false, assertNotNull(service.taskGet(id)).enabled)

        assertTrue(service.taskDelete(id))
        assertNull(service.taskGet(id))
        assertEquals(listOf(id), scope.deletedTaskIds)
        // 已删过的 id 再删一次返回 false
        assertTrue(!service.taskDelete(id))
    }

    @Test
    fun `重新判定返回参与任务数并落记录`() = runBlocking {
        val scope = FakePanelScope()
        val service = services(panelScope = scope)
        val id = assertNotNull(service.taskSave(assertNotNull(service.taskGet(0)).copy(title = "读书")).taskId)

        assertEquals(1, service.taskReevaluate().count)
        // 没有采集值 → 未达成，记录仍会写入
        assertEquals(false, scope.taskStore.getRecord(id, Dates.todayString())?.completed)
    }

    @Test
    fun `任务数据源与规则分组按应用两级返回`() = runBlocking {
        val scope = FakePanelScope(
            ruleStore = FakeRuleStore(
                listOf(
                    CaptureRuleRecord(
                        id = 7L,
                        packageName = "com.ss.android.lark",
                        sourceName = "SCREEN_TIME",
                        bucketName = "DURATION_MINUTES",
                        includeKeywords = "打卡",
                    ),
                ),
            ),
            customs = listOf(SourceRef.Custom(3L, "背单词", MetricBucket.FLAG)),
        )
        val service = ApplicationServices(
            FakeSettings(),
            FakeAppInfo(),
            FakeDashboardStore(),
            FakePluginHost(),
            scope,
            appLabelResolver = { "飞书" },
        )

        val sources = service.taskSources()
        assertEquals(listOf("SCREEN_TIME", "MANUAL", "CUSTOM_3"), sources.map { it.sourceKey })
        assertEquals("原生", sources.first().groupName)
        assertEquals("自建", sources.last().groupName)
        assertEquals(listOf("FLAG"), sources.last().buckets.map { it.name })

        val group = service.ruleGroups().single()
        assertEquals("飞书", group.appLabel)
        assertEquals("com.ss.android.lark", group.packageName)
        assertEquals("打卡", group.rules.single().keywords)
        assertEquals("每日 · 全天", group.rules.single().summary)
    }

    @Test
    fun `未装配面板后端时任务接口返回降级结果`() = runBlocking {
        val service = services()

        assertEquals(0L, assertNotNull(service.taskGet(0L)).id)
        val saved = service.taskSave(assertNotNull(service.taskGet(0L)))
        assertTrue(!saved.ok)
        assertEquals(false, service.taskDelete(1L))
        assertEquals(false, service.taskSetEnabled(1L, false))
        assertEquals(false, service.taskMarkDone(1L).ok)
        assertEquals(0, service.taskReevaluate().count)
        assertTrue(service.taskSources().isEmpty())
        assertTrue(service.ruleGroups().isEmpty())
    }

    @Test
    fun `图表卡按配置产出序列与环形目标`() = runBlocking {
        val scope = FakePanelScope()
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(DashboardTab(tabId = "user_1", name = "自建", order = 0))
        }
        val service = services(dashboard = dashboard, panelScope = scope)
        // 先有一条任务与当天记录：每日得分序列才有数据，环形进度才有目标值
        val taskId = assertNotNull(
            service.taskSave(assertNotNull(service.taskGet(0)).copy(title = "读书")).taskId,
        )
        service.taskReevaluate()

        dashboard.cards["user_1"] = listOf(
            DashboardCard(
                cardId = "chart_line",
                type = "CHART",
                order = 0,
                tabId = "user_1",
                configJson = ChartConfigCodec.encode(
                    ChartCardConfig(
                        title = "得分趋势",
                        chartType = ChartType.LINE,
                        series = listOf(
                            ChartSeriesConfig(
                                sourceKey = "BUILTIN",
                                metricKey = BuiltinSeries.DAILY_SCORE.metricKey,
                                label = "每日得分",
                                unit = "分",
                            ),
                        ),
                        timeWindowDays = 7,
                    ),
                ),
            ),
            DashboardCard(
                cardId = "chart_ring",
                type = "CHART",
                order = 1,
                tabId = "user_1",
                configJson = ChartConfigCodec.encode(
                    ChartCardConfig(
                        chartType = ChartType.RING,
                        series = listOf(
                            ChartSeriesConfig(
                                sourceKey = "SCREEN_TIME",
                                metricKey = "DURATION_MINUTES",
                                label = "屏幕使用",
                                unit = "分钟",
                            ),
                        ),
                        timeWindowDays = 7,
                    ),
                ),
            ),
            DashboardCard(cardId = "todo", type = "TODO", order = 2, tabId = "user_1"),
        )

        val data = service.chartData("user_1")

        // 只返回图表卡
        assertEquals(setOf("chart_line", "chart_ring"), data.keys)
        val line = assertNotNull(data["chart_line"])
        assertEquals("OK", line.state)
        assertEquals("得分趋势", line.title)
        assertEquals("LINE", line.chartType)
        val model = assertNotNull(line.model)
        assertTrue(model.series.isNotEmpty())
        assertEquals("每日得分", model.series.first().label)
        assertEquals("LEFT", model.series.first().axis)
        assertEquals("分", model.leftUnit)

        // 目标值复用任务阈值；任务已建、阈值 30
        val ring = assertNotNull(data["chart_ring"])
        assertEquals("RING", ring.chartType)
        assertEquals(30.0, ring.ringTarget)
        assertTrue(taskId > 0L)
    }

    @Test
    fun `图表配置损坏与未装配后端分别降级`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(DashboardTab(tabId = "user_1", name = "自建", order = 0))
            cards["user_1"] = listOf(
                DashboardCard(
                    cardId = "bad",
                    type = "CHART",
                    order = 0,
                    tabId = "user_1",
                    configJson = "{",
                ),
            )
        }
        val service = services(dashboard = dashboard, panelScope = FakePanelScope())

        val bad = assertNotNull(service.chartData("user_1")["bad"])
        assertEquals("CONFIG_ERROR", bad.state)
        assertTrue(bad.configError)
        assertNull(bad.model)
        assertNotNull(bad.message)

        // 非图表页签返回空表；未装配面板后端时数据与序列候选都为空
        assertTrue(service.chartData("builtin_rules").isEmpty())
        assertTrue(services().chartData("user_1").isEmpty())
        assertTrue(services().chartSources().isEmpty())
    }

    @Test
    fun `图表卡需要可渲染的配置才能添加与修改`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(DashboardTab(tabId = "user_1", name = "自建", order = 0))
        }
        val service = services(dashboard = dashboard)
        val config = assertNotNull(
            ChartConfigCodec.encode(
                ChartCardConfig(
                    chartType = ChartType.LINE,
                    series = listOf(
                        ChartSeriesConfig(
                            sourceKey = "BUILTIN",
                            metricKey = BuiltinSeries.DAILY_SCORE.metricKey,
                            label = "每日得分",
                            unit = "分",
                        ),
                    ),
                    timeWindowDays = 7,
                ),
            ),
        )

        // 缺配置、配置损坏都不能入库
        assertTrue(!service.addCard("user_1", "CHART").ok)
        assertTrue(!service.addCard("user_1", "CHART", configJson = "{").ok)

        assertTrue(service.addCard("user_1", "CHART", configJson = config).ok)
        val card = dashboard.cards.getValue("user_1").single()
        assertEquals("CHART", card.type)
        assertEquals(config, card.configJson)
        // 图表采用配置里的序列，不占用指标卡绑定字段
        assertNull(card.sourceKey)
        assertNull(card.metricKey)

        // 修改时同样校验：坏配置拒绝，好配置落库
        assertTrue(!service.updateCardConfig("user_1", card.cardId, "{"))
        assertTrue(service.updateCardConfig("user_1", card.cardId, config))
        assertEquals(config, dashboard.cards.getValue("user_1").single().configJson)

        // 非图表卡仍可存任意 JSON（保持 B 阶段行为）
        dashboard.cards["user_1"] = listOf(
            DashboardCard(cardId = "todo", type = "TODO", order = 0, tabId = "user_1"),
        )
        assertTrue(service.updateCardConfig("user_1", "todo", """{"version":1}"""))
    }

    @Test
    fun `图表可选序列包含内置业务序列并按任务展开`() = runBlocking {
        val scope = FakePanelScope()
        val service = services(panelScope = scope)
        assertNotNull(
            service.taskSave(assertNotNull(service.taskGet(0)).copy(title = "读书")).taskId,
        )

        val sources = service.chartSources()

        // 采集源照常出现，分组名与指标卡一致
        assertTrue(sources.any { it.sourceKey == "SCREEN_TIME" && it.displayName == "原生" })
        // 不需要任务的业务序列一条即可
        assertTrue(
            sources.any {
                it.sourceKey == "BUILTIN" &&
                    it.metricKey == BuiltinSeries.DAILY_SCORE.metricKey &&
                    it.taskId == null
            },
        )
        // 需要任务的业务序列按任务各展开一项，标签带任务名
        val streaks = sources.filter { it.metricKey == BuiltinSeries.STREAK.metricKey }
        assertEquals(1, streaks.size)
        assertNotNull(streaks.single().taskId)
        assertTrue(streaks.single().label.contains("读书"))
    }

    @Test
    fun `plugin list 返回已装插件并标记 ready`() = runBlocking {
        val plugins = FakePluginHost(
            installed = listOf(
                PluginSummary(
                    pluginId = "mihealth",
                    displayName = "小米健康",
                    packageName = "com.lifeboard.plugin.mihealth",
                    versionName = "1.0.0",
                    archiveName = "mihealth.jsplugin",
                    metricCount = 2,
                    trusted = true,
                    signatureHashes = listOf("abc"),
                    needsLogin = true,
                ),
            ),
        )

        val result = services(plugins = plugins).pluginList()

        assertTrue(result.ready)
        assertEquals(1, result.installed.size)
        assertEquals("mihealth", result.installed.first().pluginId)
        assertTrue(result.pending.isEmpty())
        assertTrue(result.broken.isEmpty())
    }

    @Test
    fun `插件卡片列表映射尺寸且树按 widget 返回`() = runBlocking {
        val tree = ColumnNode(children = emptyList(), title = "状态")
        val backend = FakeWidgetsBackend(
            entries = listOf(
                PluginWidgetEntry(
                    pluginId = "dsh",
                    pluginName = "DSH",
                    widgetId = "chat",
                    title = "对话",
                    size = WidgetSize.LARGE,
                ),
            ),
            trees = mapOf("dsh/chat" to tree),
        )
        val service = services(widgets = backend)

        val list = service.widgetList().single()
        assertEquals("dsh", list.pluginId)
        assertEquals("LARGE", list.size)
        assertEquals("对话", list.title)
        assertEquals(tree, service.widgetTree("dsh", "chat"))
        // 找不到的 widget 与未装配后端都返回 null
        assertNull(service.widgetTree("dsh", "missing"))
        assertTrue(services().widgetList().isEmpty())
        assertNull(services().widgetTree("dsh", "chat"))
    }

    @Test
    fun `插件动作成功带回提示失败折成 ok false`() = runBlocking {
        val service = services(
            widgets = FakeWidgetsBackend(actionHandler = { ActionResult.ShowMessage("已提交") }),
        )
        val done = service.pluginAction("dsh", "submit", null)
        assertTrue(done.ok)
        assertEquals("已提交", done.message)

        val throwing = services(
            widgets = FakeWidgetsBackend(actionHandler = { error("插件报错") }),
        ).pluginAction("dsh", "submit", null)
        assertTrue(!throwing.ok)
        assertEquals("插件报错", throwing.message)

        // 未装配插件后端
        assertTrue(!services().pluginAction("dsh", "submit", null).ok)
    }

    @Test
    fun `插件卡片按插件与 widget 判重入库`() = runBlocking {
        val dashboard = FakeDashboardStore().apply {
            tabs = listOf(DashboardTab(tabId = "user_1", name = "自建", order = 0))
        }
        val service = services(dashboard = dashboard)
        val config = PluginWidgetCodec.encode(
            PluginWidgetConfig(pluginId = "dsh", widgetId = "chat", size = WidgetSize.LARGE),
        )

        // 缺配置/坏配置不能入库
        assertTrue(!service.addCard("user_1", "PLUGIN_WIDGET").ok)
        assertTrue(!service.addCard("user_1", "PLUGIN_WIDGET", configJson = "{").ok)

        assertTrue(service.addCard("user_1", "PLUGIN_WIDGET", configJson = config).ok)
        val card = dashboard.cards.getValue("user_1").single()
        assertEquals("PLUGIN_WIDGET", card.type)
        assertEquals("dsh", PluginWidgetCodec.decode(card.configJson)?.pluginId)
        assertNull(card.sourceKey)

        // 同一插件同一 widget 第二次被拒；换一个 widget 可以
        assertTrue(!service.addCard("user_1", "PLUGIN_WIDGET", configJson = config).ok)
        val other = PluginWidgetCodec.encode(
            PluginWidgetConfig(pluginId = "dsh", widgetId = "status"),
        )
        assertTrue(service.addCard("user_1", "PLUGIN_WIDGET", configJson = other).ok)
        assertEquals(2, dashboard.cards.getValue("user_1").size)
    }
}
