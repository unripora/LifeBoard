package com.lifeboard.shared.service

import com.lifeboard.core.util.Dates
import com.lifeboard.plugin.api.MetricBucket
import com.lifeboard.shared.panel.MetricCandidate
import com.lifeboard.shared.panel.MetricQueryService
import com.lifeboard.shared.panel.PanelScope
import com.lifeboard.shared.panel.SOURCE_GROUP_CUSTOM
import com.lifeboard.shared.panel.SOURCE_GROUP_NATIVE
import com.lifeboard.shared.panel.SourceResolver
import com.lifeboard.shared.panel.candidates
import com.lifeboard.shared.repository.model.CustomSourceRecord
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * 指标页服务（S5）。
 *
 * ## 为什么复用 `MetricQueryService.candidates`
 *
 * 「有哪些指标」必须与「添加指标卡」的下拉完全一致，否则用户会发现
 * 「这里有小米健康，加卡片时却没有」。两处共用同一份候选产出是唯一可靠的做法；
 * 本服务只把候选与当天读数摊平成 DTO。
 *
 * ## 读数口径
 *
 * 取当天那一行（不是「最近有数据的日期」）：这个页面回答的是「今天在记吗」，
 * 翻出三天前的数字会让人误以为今天已经记过。
 *
 * @param panelScope 面板数据入口；未装配时返回空分组
 */
class MetricsService(
    private val panelScope: PanelScope? = null,
    private val todayProvider: () -> String = { Dates.todayString() },
) {

    /** 对应桥方法 `metrics.page` */
    suspend fun page(): MetricsPageDto = withContext(Dispatchers.Default) {
        val date = todayProvider()
        val scope = panelScope
        if (scope == null) {
            return@withContext MetricsPageDto(date, "暂无指标", emptyList())
        }

        val resolver = SourceResolver(scope)
        val loaded = runCatching {
            MetricQueryService(scope).candidates(scope).map { candidate ->
                candidate.groupName to itemsOf(candidate, scope, resolver, date)
            }.groupBy({ it.first }, { it.second })
                .map { (name, lists) -> MetricsGroupDto(name, lists.flatten()) }
                .sortedWith(GROUP_ORDER)
        }.getOrDefault(emptyList())

        MetricsPageDto(
            today = date,
            summary = if (loaded.isEmpty()) {
                "暂无指标"
            } else {
                loaded.joinToString(" · ") { "${it.name} ${it.items.size}" }
            },
            groups = loaded,
        )
    }

    /**
     * 对应桥方法 `metrics.create`：新建自定义指标。
     *
     * 直接写 `custom_source` 表（经 `ruleStore`），与规则页「新建数据源」同一落库点；
     * 空名字直接拒绝，避免把空名写进没有非空约束的表。
     */
    suspend fun create(name: String, bucket: String): Boolean {
        val scope = panelScope ?: return false
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return false
        val target = MetricBucket.entries.firstOrNull { it.name == bucket.uppercase() }
            ?: MetricBucket.COUNT
        return runCatching {
            withContext(Dispatchers.IO) {
                scope.ruleStore.saveCustomSource(
                    CustomSourceRecord(
                        displayName = trimmed,
                        bucket = target.name,
                        createdAt = System.currentTimeMillis(),
                    ),
                )
            }
            true
        }.getOrDefault(false)
    }

    /** 一个候选源展开成若干行（插件一个源可能有多个指标） */
    private suspend fun itemsOf(
        candidate: MetricCandidate,
        scope: PanelScope,
        resolver: SourceResolver,
        date: String,
    ): List<MetricItemDto> = candidate.metrics.map { option ->
        // 量纲必须走 resolver：插件源的量纲只存在于插件自己的声明里
        val reading = runCatching {
            resolver.resolveReading(candidate.sourceKey, option.metricKey)
        }.getOrNull()
        val bucket = reading?.bucket
        val value = if (bucket == null) {
            null
        } else {
            runCatching {
                scope.metricStore.getMetric(candidate.sourceKey, date, bucket.name)?.value
            }.getOrNull()
        }
        val unit = reading?.unit ?: option.unit

        MetricItemDto(
            sourceKey = candidate.sourceKey,
            metricKey = option.metricKey,
            displayName = candidate.displayName,
            metricLabel = reading?.metricLabel ?: option.label,
            unit = unit,
            valueText = formatValue(value, unit),
            hasData = value != null,
        )
    }

    private companion object {
        /** 分组展示顺序：原生 → 自定义 → 插件（与 Compose 版一致） */
        val GROUP_ORDER: Comparator<MetricsGroupDto> = compareBy(
            {
                when (it.name) {
                    SOURCE_GROUP_NATIVE -> 0
                    SOURCE_GROUP_CUSTOM -> 1
                    else -> 2
                }
            },
            { it.name },
        )

        /** 整数不显示小数点；没有数据时「暂无数据」，不写 0 */
        fun formatValue(value: Double?, unit: String): String {
            if (value == null) return "暂无数据"
            val shown = if (value == value.toLong().toDouble()) {
                value.toLong().toString()
            } else {
                String.format("%.1f", value)
            }
            return if (unit.isBlank()) shown else "$shown $unit"
        }
    }
}
