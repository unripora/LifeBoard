package com.lifeboard.shared.panel

import com.lifeboard.shared.dashboard.CardType
import com.lifeboard.shared.dashboard.PluginWidgetCodec
import com.lifeboard.shared.dashboard.PluginWidgetConfig
import com.lifeboard.plugin.api.WidgetSize
import com.lifeboard.shared.repository.model.DashboardCard
import kotlin.test.Test
import kotlin.test.assertEquals

/** 插件卡片的列宽与分行：大卡跨两列，放不下时必须换行而不是压窄 */
class WidgetLayoutTest {

    private fun card(type: CardType, config: String? = null, id: String = "c"): DashboardCard =
        DashboardCard(cardId = id, type = type.name, order = 0, tabId = "t", configJson = config)

    private fun largeWidget(id: String = "w"): DashboardCard = card(
        CardType.PLUGIN_WIDGET,
        PluginWidgetCodec.encode(PluginWidgetConfig("plugin", id, WidgetSize.LARGE)),
        id,
    )

    @Test
    fun `large widget spans two columns but never more than available`() {
        assertEquals(2, cardSpan(largeWidget(), 3))
        assertEquals(2, cardSpan(largeWidget(), 2))
        // 手机一列时不能占两列，否则 weight 会把整行撑爆
        assertEquals(1, cardSpan(largeWidget(), 1))
    }

    @Test
    fun `small widget and builtin cards span one column`() {
        assertEquals(1, cardSpan(card(CardType.SCORE), 4))
        val small = card(
            CardType.PLUGIN_WIDGET,
            PluginWidgetCodec.encode(PluginWidgetConfig("plugin", "w", WidgetSize.SMALL)),
        )
        assertEquals(1, cardSpan(small, 4))
    }

    @Test
    fun `chunk starts a new row when the next span does not fit`() {
        val small = card(CardType.SCORE, id = "a")
        val large = largeWidget(id = "b")
        val rows = chunkBySpan(listOf(0 to small, 1 to large, 2 to small), columns = 3)
        // small + large = 3 列放满一行，第三张进下一行
        assertEquals(2, rows.size)
        assertEquals(listOf(0, 1), rows[0].map { it.first })
        assertEquals(listOf(2), rows[1].map { it.first })
    }

    @Test
    fun `chunk keeps original indices for drag and drop`() {
        val rows = chunkBySpan(
            listOf(0 to card(CardType.SCORE, id = "a"), 1 to card(CardType.SCORE, id = "b")),
            columns = 1,
        )
        assertEquals(listOf(listOf(0), listOf(1)), rows.map { row -> row.map { it.first } })
    }
}
