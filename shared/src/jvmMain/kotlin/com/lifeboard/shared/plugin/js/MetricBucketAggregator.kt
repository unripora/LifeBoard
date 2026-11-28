package com.lifeboard.shared.plugin.js

import com.lifeboard.plugin.api.ChartPoint
import com.lifeboard.plugin.api.MetricSample
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.YearMonth
import java.time.temporal.TemporalAdjusters

/** 聚合的时间桶粒度 */
enum class MetricBucket {
    DAY,
    WEEK,
    MONTH,
}

/** 桶内聚合方式 */
enum class MetricAgg {
    AVG,
    MIN,
    MAX,
    SUM,
    COUNT,
}

/**
 * 把按天落库的指标样本聚合成时间桶序列。
 *
 * ## 为什么在宿主侧做
 *
 * 插件要画趋势图，但不想为「按周/月聚合、补零、时区、周起点」各写一遍——
 * 不同插件写法不一致，同一张卡片在不同插件里会呈现出不同的桶边界。
 * 宿主统一实现后，所有插件的趋势图口径一致。
 *
 * ## 约定
 *
 * - 日期区间为 `[today - (days - 1), today]`，含今天
 * - 按本地时区划分（调用方传入 [today]），周桶以**周一**为起点
 * - **空桶补 0**：折线要连续，缺失的桶不能把前后两点直接连起来
 * - `AVG / MIN / MAX / SUM` 只看桶内**有值**的样本；`COUNT` 就是样本数
 *
 * 输出对齐到桶的起点日期，标签只保留人能直接读的部分（`MM-DD` / `YYYY-MM`）。
 */
object MetricBucketAggregator {

    fun aggregate(
        samples: List<MetricSample>,
        days: Int,
        bucket: MetricBucket,
        agg: MetricAgg,
        today: LocalDate = LocalDate.now(),
    ): List<ChartPoint> {
        if (days <= 0) return emptyList()
        val start = today.minusDays((days - 1).toLong())
        val end = today

        // 只收区间内、日期可解析的样本；日期解析失败属于脏数据，跳过而不是让整张图消失
        val grouped = HashMap<LocalDate, MutableList<Double>>()
        samples.forEach { sample ->
            val date = runCatching { LocalDate.parse(sample.date) }.getOrNull() ?: return@forEach
            if (date.isBefore(start) || date.isAfter(end)) return@forEach
            grouped.getOrPut(bucketKey(date, bucket)) { mutableListOf() }.add(sample.value)
        }

        val keys = bucketKeys(start, end, bucket)
        return keys.map { key ->
            ChartPoint(
                label = labelOf(key, bucket),
                value = reduce(grouped[key].orEmpty(), agg),
            )
        }
    }

    /** 一个日期属于哪个桶，用桶的起点日期表示 */
    private fun bucketKey(date: LocalDate, bucket: MetricBucket): LocalDate = when (bucket) {
        MetricBucket.DAY -> date
        MetricBucket.WEEK -> date.with(TemporalAdjusters.previousOrSame(DayOfWeek.MONDAY))
        MetricBucket.MONTH -> date.withDayOfMonth(1)
    }

    /** 覆盖整个区间的桶起点序列（升序），用于补零 */
    private fun bucketKeys(start: LocalDate, end: LocalDate, bucket: MetricBucket): List<LocalDate> {
        val keys = ArrayList<LocalDate>()
        when (bucket) {
            MetricBucket.DAY -> {
                var cursor = start
                while (!cursor.isAfter(end)) {
                    keys += cursor
                    cursor = cursor.plusDays(1)
                }
            }
            MetricBucket.WEEK -> {
                var cursor = bucketKey(start, MetricBucket.WEEK)
                val last = bucketKey(end, MetricBucket.WEEK)
                while (!cursor.isAfter(last)) {
                    keys += cursor
                    cursor = cursor.plusWeeks(1)
                }
            }
            MetricBucket.MONTH -> {
                var cursor = YearMonth.from(start)
                val last = YearMonth.from(end)
                while (!cursor.isAfter(last)) {
                    keys += cursor.atDay(1)
                    cursor = cursor.plusMonths(1)
                }
            }
        }
        return keys
    }

    private fun reduce(values: List<Double>, agg: MetricAgg): Double {
        if (values.isEmpty()) return 0.0
        return when (agg) {
            MetricAgg.AVG -> values.sum() / values.size
            MetricAgg.MIN -> values.minOrNull() ?: 0.0
            MetricAgg.MAX -> values.maxOrNull() ?: 0.0
            MetricAgg.SUM -> values.sum()
            MetricAgg.COUNT -> values.size.toDouble()
        }
    }

    private fun labelOf(key: LocalDate, bucket: MetricBucket): String = when (bucket) {
        MetricBucket.MONTH -> "${key.year}-${key.monthValue.toString().padStart(2, '0')}"
        else -> "${key.monthValue.toString().padStart(2, '0')}-${key.dayOfMonth.toString().padStart(2, '0')}"
    }
}
