package com.lifeboard.shared.plugin.js

import com.lifeboard.plugin.api.ChartPoint
import com.lifeboard.plugin.api.MetricSample
import java.time.LocalDate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * [MetricBucketAggregator] 的桶边界与聚合口径。
 *
 * 这些规则错了不会崩溃，只会让趋势图「看起来对、数不对」——
 * 例如周从周日开始、空桶被前一个值填满，用户很难察觉。
 */
class MetricBucketAggregatorTest {

    private val today = LocalDate.parse("2026-03-05") // 星期四

    private fun samples(vararg pairs: Pair<String, Double>) =
        pairs.map { MetricSample(date = it.first, value = it.second) }

    private fun labels(points: List<ChartPoint>) = points.map { it.label }

    private fun values(points: List<ChartPoint>) = points.map { it.value }

    @Test
    fun `day 桶按天对齐并补零`() {
        val result = MetricBucketAggregator.aggregate(
            samples = samples(
                "2026-03-01" to 10.0,
                "2026-03-03" to 20.0,
                "2026-03-05" to 30.0,
            ),
            days = 5,
            bucket = MetricBucket.DAY,
            agg = MetricAgg.AVG,
            today = today,
        )
        assertEquals(listOf("03-01", "03-02", "03-03", "03-04", "03-05"), labels(result))
        assertEquals(listOf(10.0, 0.0, 20.0, 0.0, 30.0), values(result))
    }

    @Test
    fun `week 桶以周一为起点，跨周样本分别聚合`() {
        // 区间 02-20(周五) .. 03-05(周四)，桶起点为 02-16 / 02-23 / 03-02
        val result = MetricBucketAggregator.aggregate(
            samples = samples(
                "2026-02-20" to 1.0,
                "2026-02-21" to 3.0,
                "2026-02-24" to 5.0,
                "2026-03-03" to 7.0,
            ),
            days = 14,
            bucket = MetricBucket.WEEK,
            agg = MetricAgg.SUM,
            today = today,
        )
        assertEquals(listOf("02-16", "02-23", "03-02"), labels(result))
        assertEquals(listOf(4.0, 5.0, 7.0), values(result))
    }

    @Test
    fun `month 桶跨年边界正确并补零`() {
        val result = MetricBucketAggregator.aggregate(
            samples = samples(
                "2026-01-05" to 2.0,
                "2026-01-20" to 6.0,
                "2026-03-01" to 8.0,
            ),
            days = 60, // 2026-01-05 .. 2026-03-05
            bucket = MetricBucket.MONTH,
            agg = MetricAgg.SUM,
            today = today,
        )
        assertEquals(listOf("2026-01", "2026-02", "2026-03"), labels(result))
        assertEquals(listOf(8.0, 0.0, 8.0), values(result))
    }

    @Test
    fun `五种聚合口径正确`() {
        val input = samples(
            "2026-03-01" to 10.0,
            "2026-03-03" to 20.0,
            "2026-03-05" to 30.0,
        )
        fun run(agg: MetricAgg) = MetricBucketAggregator.aggregate(
            samples = input,
            days = 5,
            bucket = MetricBucket.MONTH,
            agg = agg,
            today = today,
        ).single().value

        // 整个 3 月只有一个桶
        assertEquals(20.0, run(MetricAgg.AVG), 1e-9)
        assertEquals(10.0, run(MetricAgg.MIN), 1e-9)
        assertEquals(30.0, run(MetricAgg.MAX), 1e-9)
        assertEquals(60.0, run(MetricAgg.SUM), 1e-9)
        assertEquals(3.0, run(MetricAgg.COUNT), 1e-9)
    }

    @Test
    fun `区间外的样本被忽略，非法日期不导致报错`() {
        val result = MetricBucketAggregator.aggregate(
            samples = samples(
                "2026-02-28" to 99.0, // 区间外
                "not-a-date" to 50.0, // 脏数据
                "2026-03-05" to 5.0,
            ),
            days = 2,
            bucket = MetricBucket.DAY,
            agg = MetricAgg.MAX,
            today = today,
        )
        assertEquals(listOf("03-04", "03-05"), labels(result))
        assertEquals(listOf(0.0, 5.0), values(result))
    }

    @Test
    fun `非正窗口返回空`() {
        assertTrue(
            MetricBucketAggregator.aggregate(
                samples = samples("2026-03-05" to 1.0),
                days = 0,
                bucket = MetricBucket.DAY,
                agg = MetricAgg.AVG,
                today = today,
            ).isEmpty(),
        )
    }
}
