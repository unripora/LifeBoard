package com.lifeboard.shared.panel

import com.lifeboard.core.util.Dates
import com.lifeboard.shared.dashboard.BuiltinSeries
import com.lifeboard.shared.dashboard.ChartAxis
import com.lifeboard.shared.dashboard.ChartConfigCodec
import com.lifeboard.shared.dashboard.ChartDensity
import com.lifeboard.shared.dashboard.ChartType
import com.lifeboard.shared.service.ChartCardDataDto
import com.lifeboard.shared.service.ChartModelDto
import com.lifeboard.shared.service.ChartPointDto
import com.lifeboard.shared.service.ChartSeriesDto
import com.lifeboard.shared.service.ChartSourceDto
import com.lifeboard.shared.service.CategoryDto

/**
 * 一张图表卡的渲染输入（M5b-D）。
 *
 * 与 [MetricCardState] 并列而不是合并：图表读的是整段时间窗，
 * 指标卡读的是单点值，两者的失败模式与刷新时机都不同。
 *
 * 从 `PanelViewModel` 移到此处：Web 桥与 Compose 面板要产出同一份读数，
 * 读数逻辑必须有唯一实现，状态类型也跟着搬过来。
 *
 * @property model 已经整形好的渲染模型；null 表示配置损坏或只有分类数据
 */
data class ChartCardState(
    val cardId: String,
    val tabId: String,
    val model: ChartRenderModel?,
    /** 图表形态。渲染器据此决定用哪套画法 */
    val chartType: ChartType = ChartType.LINE,
    /** 分类占比，仅饼图使用 */
    val categories: CategoryBreakdown? = null,
    /** 环形进度的目标值；null 表示没有可用目标 */
    val ringTarget: Double? = null,
    /** 卡片标题：用户自定义名，没命名时是类型名 */
    val title: String = "",
    /** 方块密度。渲染器与卡片外壳都按它换排版 */
    val density: ChartDensity = ChartDensity.COMFORTABLE,
    val configError: Boolean = false,
)

/**
 * 图表卡的数据入口（M5b-D）。
 *
 * ## 为什么独立成服务
 *
 * 图表读数原本写在 `PanelViewModel.readChartCard` 里，只有 Compose 能调。
 * Web 壳需要同一份结果，若在 `ApplicationServices` 里再写一遍查询，
 * 两条实现迟早漂移（例如新增图表形态时只改了一边）。
 * 所以把查询逻辑整体搬到这里，ViewModel 与桥接层都只做调用与映射。
 *
 * ## 配置损坏与无数据分开
 *
 * 前者是「这张卡需要重新配置」，后者是「源没了或时间窗内没数据」，
 * 用户要做的动作不同，不能都折成一张空白卡。
 *
 * @param scope 面板业务层入口
 */
class ChartCardService(private val scope: PanelScope) {

    /**
     * 读一张图表卡。
     *
     * @param tabId 所属页签，原样带回 [ChartCardState] 供按页签替换读数
     * @param configJson 卡片上保存的配置 JSON
     * @param today 今天，`yyyy-MM-dd`
     */
    suspend fun read(
        tabId: String,
        cardId: String,
        configJson: String?,
        today: String = Dates.todayString(),
    ): ChartCardState {
        val config = ChartConfigCodec.decode(configJson)
            ?: return ChartCardState(cardId = cardId, tabId = tabId, model = null, configError = true)

        // 饼图读分类数据，不走时间序列：两者是不同的查询路径
        if (config.chartType == ChartType.PIE) {
            val categories = ChartQueryService(scope).readCategoryBreakdown(
                sourceKey = config.categorySourceKey.orEmpty(),
                topN = config.topN ?: DEFAULT_TOP_N,
                days = config.timeWindowDays,
                today = today,
            )
            return ChartCardState(
                cardId = cardId,
                tabId = tabId,
                model = null,
                chartType = ChartType.PIE,
                categories = categories,
                title = config.displayTitle(),
                density = config.density,
            )
        }

        // 热力图与环形进度只用第一条序列：一张图只有一种深浅标度 / 一个当前值，
        // 多读几条既画不出来，也会白跑查询
        val requestedSeries = when (config.chartType) {
            ChartType.HEATMAP, ChartType.RING -> config.series.take(1)
            else -> config.series
        }
        val query = ChartQueryService(scope)
        val loaded = requestedSeries.map { series ->
            query.readConfiguredSeries(
                sourceKey = series.sourceKey,
                metricKey = series.metricKey,
                label = series.label,
                unit = series.unit,
                days = config.timeWindowDays,
                today = today,
                taskId = series.taskId,
            )
        }
        // 顺序必须与 loaded 一一对应：渲染模型按顺序配对轴，
        // 同一个指标可以带不同任务、挂不同轴各出现一次
        val requested = requestedSeries.map {
            RequestedSeries(
                label = it.label,
                unit = it.unit,
                axis = if (it.axis == ChartAxis.RIGHT) ChartAxisSlot.RIGHT else ChartAxisSlot.LEFT,
            )
        }
        // 环形进度要目标值：复用任务规则里的阈值。只有单序列形态才需要，
        // 多序列各自一个目标没有可比性
        val ringTarget = if (config.chartType == ChartType.RING) {
            val first = requestedSeries.firstOrNull()
            if (first == null) null else resolveRingTarget(
                sourceKey = first.sourceKey,
                metricKey = first.metricKey,
                tasks = scope.taskStore.getAll(),
            )
        } else {
            null
        }
        return ChartCardState(
            cardId = cardId,
            tabId = tabId,
            model = buildChartRenderModel(requested, loaded, showLegend = config.showLegend),
            chartType = config.chartType,
            ringTarget = ringTarget,
            title = config.displayTitle(),
            density = config.density,
        )
    }

    /**
     * 可画序列的候选（M5b-D）。
     *
     * 与 Compose 配置弹窗同一份口径：
     * - 采集源按「每个指标一项」摊平，`sourceKey` 已经算好（插件源要带指标后缀）
     * - 内置业务序列排在最后；需要任务的（连击 / 单条规则完成率）按任务各展开一项，
     *   把 `taskId` 一并给出，前端不必再维护「哪些序列必须选任务」
     *
     * [ChartSourceDto.displayName] 存的是分组名（插件展示名 / 原生 / 自定义 / 内置），
     * 前端按它分组即可，与 Compose 的选择器观感一致。
     */
    suspend fun sources(): List<ChartSourceDto> {
        val metrics = MetricQueryService(scope).candidates(scope).flatMap { candidate ->
            candidate.metrics.map { option ->
                ChartSourceDto(
                    sourceKey = candidate.sourceKeyFor(option),
                    displayName = candidate.groupName,
                    // 内置源与自建源的指标键为空：图表配置要求必填，且查询层会把
                    // MetricBucket 枚举名当指标键解读，所以这里补上源自己的量纲名
                    metricKey = option.metricKey ?: bucketNameOf(candidate.sourceKey),
                    // 只有一个指标的源直接用源名，与它作为指标卡时的叫法一致
                    label = if (candidate.metrics.size > 1) option.label else candidate.displayName,
                    unit = option.unit,
                    taskId = null,
                )
            }
        }
        val tasks = runCatching { scope.taskStore.getAll() }.getOrDefault(emptyList())
        val builtin = BuiltinSeries.entries.flatMap { series ->
            if (!series.needsTask) {
                listOf(series.toSource(taskId = null, taskLabel = null))
            } else {
                tasks.map { task -> series.toSource(taskId = task.id, taskLabel = task.title) }
            }
        }
        return metrics + builtin
    }

    private fun BuiltinSeries.toSource(taskId: Long?, taskLabel: String?): ChartSourceDto =
        ChartSourceDto(
            sourceKey = BUILTIN_SOURCE_KEY,
            displayName = GROUP_BUILTIN,
            metricKey = metricKey,
            // 任务类序列把任务名带进标签，否则两条「连击」在清单里同名
            label = if (taskLabel.isNullOrBlank()) label else "$label · $taskLabel",
            unit = unit,
            taskId = taskId,
        )

    /**
     * 内置 / 自建源只能读出自己那一种量纲，把它当作指标键写入配置。
     *
     * 查询层（`SourceResolver.resolveReading`）对非插件源就是这么解读 `metricKey` 的，
     * 所以这里补的不是占位值，而是与读取路径完全一致的键。源解析失败时退回空串，
     * 前端会在保存前按「缺少必要信息」拦下。
     */
    private suspend fun bucketNameOf(sourceKey: String): String =
        runCatching { SourceResolver(scope).resolve(sourceKey).bucket.name }.getOrDefault("")

    private companion object {
        /** 内置业务序列在配置里使用的 sourceKey，真正的分派依据是 metricKey */
        const val BUILTIN_SOURCE_KEY = "BUILTIN"
        const val GROUP_BUILTIN = "内置"

        /** 饼图默认显示项数，与查询层缺省值一致 */
        const val DEFAULT_TOP_N = 5
    }
}

/**
 * 把渲染状态折成桥上的数据契约。
 *
 * `state` 只表达「用户该做什么」：`CONFIG_ERROR` 要改配置，`NO_DATA` 等等或换时间窗，
 * `SOURCE_UNAVAILABLE` 要重新绑定，`OK` 正常画图。具体原因在同一条 `message` 里。
 */
fun ChartCardState.toDto(): ChartCardDataDto {
    val (state, message) = statusOf()
    return ChartCardDataDto(
        cardId = cardId,
        state = state,
        chartType = chartType.name,
        title = title,
        density = density.name,
        configError = configError,
        model = model?.toDto(),
        categories = categories?.slices?.map { CategoryDto(label = it.label, value = it.value) },
        ringTarget = ringTarget,
        message = message,
    )
}

private fun ChartCardState.statusOf(): Pair<String, String?> = when {
    configError -> "CONFIG_ERROR" to "图表配置已损坏，请重新配置这张卡"

    categories != null -> when (val status = categories.status) {
        is SeriesStatus.SourceUnavailable -> "SOURCE_UNAVAILABLE" to status.reason
        is SeriesStatus.NoData -> "NO_DATA" to "所选时间窗内没有分类数据"
        is SeriesStatus.Partial -> "OK" to status.reason
        SeriesStatus.Ok -> "OK" to null
    }

    model == null -> "NO_DATA" to "所选时间窗内没有可显示的数据"

    model.series.isEmpty() ->
        "NO_DATA" to (model.warnings.firstOrNull() ?: "所选时间窗内没有可显示的数据")

    else -> "OK" to null
}

private fun ChartRenderModel.toDto(): ChartModelDto = ChartModelDto(
    xLabels = xLabels,
    series = series.map { placed ->
        ChartSeriesDto(
            label = placed.series.label,
            unit = placed.series.unit,
            axis = placed.axis.name,
            points = placed.series.points.map { ChartPointDto(date = it.date, value = it.value) },
        )
    },
    leftUnit = leftUnit,
    rightUnit = rightUnit,
    warnings = warnings,
    showLegend = showLegend,
)
