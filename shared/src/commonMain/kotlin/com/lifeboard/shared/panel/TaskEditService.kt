package com.lifeboard.shared.panel

import com.lifeboard.core.model.RemindLevel
import com.lifeboard.core.model.SourceType
import com.lifeboard.core.model.TaskConfig
import com.lifeboard.core.model.TimeSource
import com.lifeboard.core.schedule.RepeatType
import com.lifeboard.core.schedule.ScheduleRule
import com.lifeboard.core.schedule.TimeWindow
import com.lifeboard.plugin.api.MetricBucket
import com.lifeboard.plugin.api.SourceRef
import com.lifeboard.shared.service.BucketDto
import com.lifeboard.shared.service.RuleDto
import com.lifeboard.shared.service.RuleGroupDto
import com.lifeboard.shared.service.ScheduleDto
import com.lifeboard.shared.service.TaskDto
import com.lifeboard.shared.service.TaskMarkResultDto
import com.lifeboard.shared.service.TaskSaveResultDto
import com.lifeboard.shared.service.TaskSourceDto
import com.lifeboard.shared.service.WindowDto

/** 每个数据源一期的可用分桶，避免用户选出采集不到的组合。任务编辑服务共用同一份口径 */
internal val SOURCE_BUCKETS: Map<SourceType, List<MetricBucket>> = mapOf(
    SourceType.SCREEN_TIME to listOf(MetricBucket.DURATION_MINUTES),
    SourceType.MANUAL to listOf(MetricBucket.FLAG),
)

/**
 * 任务编辑与任务交互的服务层（M5b-C）。
 *
 * ## 为什么需要这一层
 *
 * `TaskConfig` 里的 `source` / `schedule` 都是领域对象（`SourceRef`、`ScheduleRule`），
 * 而 `ScheduleRule` 没有 `@Serializable`，不能直接丢给桥。Web 壳需要的是扁平 DTO，
 * 映射必须有一处唯一实现；放在桥接层会让 ApplicationBridge 膨胀，放在前端会
 * 迫使前端理解 `CUSTOM_{id}` / `PLUGIN_{id}:{metric}` 这些只有 Kotlin 侧才知道的规则。
 *
 * ## 与 Compose 的关系
 *
 * 校验文案与 `TaskEditViewModel.save` 逐字一致；保存、删除、打卡、判定的
 * 编排全部复用 [TaskRepository]，两侧行为不会分叉。
 *
 * @param scope 面板业务层入口
 * @param appLabel 包名 → 应用名；桌面 / 安卓由 `AppCatalog.label` 提供，缺省退回包名
 */
class TaskEditService(
    private val scope: PanelScope,
    private val appLabel: suspend (String) -> String = { it },
) {

    private val repo = TaskRepository(scope)

    /** 读取任务；`taskId = 0` 返回新建默认值，任务不存在返回 null */
    suspend fun load(taskId: Long): TaskDto? {
        if (taskId == 0L) return defaultDto()
        val task = repo.getTask(taskId) ?: return null
        return task.toDto()
    }

    /**
     * 保存任务。
     *
     * 校验顺序与 Compose 版一致（名称 → 阈值 → 权重 → 时段），
     * 失败时把可直接展示的文案带回去，前端不必再维护一份规则。
     */
    suspend fun save(dto: TaskDto): TaskSaveResultDto {
        val title = dto.title.trim()
        if (title.isEmpty()) return fail("任务名称不能为空")
        if (dto.threshold.isNaN() || dto.threshold <= 0.0) return fail("阈值需为大于 0 的数字")
        if (dto.weight.isNaN() || dto.weight <= 0.0) return fail("权重需为大于 0 的数字")

        val schedule = runCatching { dto.schedule.toRule() }.getOrElse {
            return fail("检测时段不合法")
        }
        val first = schedule.effectiveWindows.first()
        if (first.startMinute >= first.endMinute) return fail("检测时段结束必须晚于开始")

        val source = runCatching { SourceResolver(scope).resolve(dto.sourceKey) }.getOrElse {
            return fail("数据源已不存在：${dto.sourceKey}")
        }

        val config = TaskConfig(
            id = dto.id,
            title = title,
            source = source,
            metricBucket = resolveBucket(source, dto.bucket),
            threshold = dto.threshold,
            weight = dto.weight,
            remindLevel = remindLevelOf(dto.remindLevel, RemindLevel.WEAK),
            windowStartMinute = first.startMinute,
            windowEndMinute = first.endMinute,
            schedule = schedule,
            ruleId = dto.ruleId,
            enabled = dto.enabled,
            timeSource = TimeSource.fromName(dto.timeSource),
            doneRemindLevel = remindLevelOf(dto.doneRemindLevel, RemindLevel.NONE),
            doneToastEnabled = dto.doneToastEnabled,
            windowOffsetMinutes = dto.windowOffsetMinutes.coerceIn(-60, 60),
        )

        return runCatching { repo.saveTask(config) }.fold(
            onSuccess = { TaskSaveResultDto(ok = true, taskId = it, message = null) },
            onFailure = { fail("保存失败：${it.message ?: "未知错误"}") },
        )
    }

    /** 删除任务；任务不存在返回 false */
    suspend fun delete(taskId: Long): Boolean {
        val task = repo.getTask(taskId) ?: return false
        return runCatching { repo.deleteTask(task.id) }.isSuccess
    }

    /** 启用 / 停用；任务不存在返回 false */
    suspend fun setEnabled(taskId: Long, enabled: Boolean): Boolean {
        val task = repo.getTask(taskId) ?: return false
        return runCatching { repo.setEnabled(task, enabled) }.isSuccess
    }

    /**
     * 手动完成。
     *
     * 当日已有采集数据时拒绝：达成与否应由判定器按真实指标决定，
     * 人工覆盖会把「没做到的」记成「做到了」。
     */
    suspend fun markDone(taskId: Long): TaskMarkResultDto {
        val task = repo.getTask(taskId) ?: return TaskMarkResultDto(false, "任务不存在")
        val ok = runCatching { repo.manualMark(task) }.getOrElse {
            return TaskMarkResultDto(false, "打卡失败：${it.message ?: "未知错误"}")
        }
        return if (ok) {
            TaskMarkResultDto(true, null)
        } else {
            TaskMarkResultDto(false, "今天已经采集到数据，不能手动完成")
        }
    }

    /** 重新判定当日全部启用任务，返回参与判定的任务数 */
    suspend fun reevaluate(): Int = repo.reevaluateAll()

    /**
     * 任务可选数据源：内置源 + 自建源。
     *
     * 每个源带上它支持的桶，避免前端自己维护「屏幕时间只有时长、手动只有完成情况」这种规则。
     */
    suspend fun sources(): List<TaskSourceDto> {
        val builtin = SourceType.entries.map { type ->
            TaskSourceDto(
                sourceKey = type.name,
                displayName = type.displayName,
                groupName = GROUP_BUILTIN,
                buckets = SOURCE_BUCKETS[type].orEmpty().map { it.toDto() },
            )
        }
        val custom = scope.customSources().map { ref ->
            TaskSourceDto(
                sourceKey = ref.key,
                displayName = ref.displayName,
                groupName = GROUP_CUSTOM,
                buckets = listOf(ref.bucket.toDto()),
            )
        }
        return builtin + custom
    }

    /** 可关联的采集规则，按「应用 → 规则」两级 */
    suspend fun ruleGroups(): List<RuleGroupDto> {
        val rules = runCatching { scope.ruleStore.getEnabledRules() }.getOrElse { emptyList() }
        return rules.groupBy { it.packageName }
            .map { (pkg, list) ->
                RuleGroupDto(
                    packageName = pkg,
                    appLabel = runCatching { appLabel(pkg) }.getOrDefault(pkg).ifBlank { pkg },
                    rules = list.map { rule ->
                        RuleDto(
                            id = rule.id,
                            sourceName = rule.sourceName,
                            bucketName = rule.bucketName,
                            summary = rule.schedule.summary(),
                            keywords = rule.includeKeywords,
                        )
                    },
                )
            }
            .sortedBy { it.appLabel }
    }

    private fun fail(message: String) = TaskSaveResultDto(ok = false, taskId = null, message = message)

    /**
     * 解析量纲：必须在源支持的集合内，否则退回该源的首个可用桶。
     *
     * 与 Compose 的 `setSource` 同样的纠正策略：宁可纠正也不存出读不到数据的任务。
     */
    private fun resolveBucket(source: SourceRef, name: String): MetricBucket {
        val allowed = when (source) {
            is SourceRef.Builtin ->
                SourceType.fromKey(source.key)?.let { SOURCE_BUCKETS[it] } ?: listOf(source.bucket)
            is SourceRef.Custom -> listOf(source.bucket)
            is SourceRef.Plugin -> listOf(source.bucket)
        }
        val parsed = runCatching { MetricBucket.valueOf(name) }.getOrNull()
        return parsed?.takeIf { it in allowed } ?: allowed.first()
    }

    private fun remindLevelOf(name: String, fallback: RemindLevel): RemindLevel =
        RemindLevel.entries.firstOrNull { it.name == name } ?: fallback

    private fun MetricBucket.toDto(): BucketDto =
        BucketDto(name = name, unit = unit, label = bucketLabelOf(this))

    private fun TaskConfig.toDto(): TaskDto = TaskDto(
        id = id,
        title = title,
        sourceKey = sourceKey,
        bucket = metricBucket.name,
        threshold = threshold,
        weight = weight,
        remindLevel = remindLevel.name,
        doneRemindLevel = doneRemindLevel.name,
        doneToastEnabled = doneToastEnabled,
        windowOffsetMinutes = windowOffsetMinutes,
        ruleId = ruleId,
        timeSource = timeSource.name,
        enabled = enabled,
        schedule = schedule.toDto(),
    )

    private fun ScheduleRule.toDto(): ScheduleDto = ScheduleDto(
        windows = effectiveWindows.map { WindowDto(it.startMinute, it.endMinute) },
        startDate = startDate,
        endDate = endDate,
        repeatType = repeatType.name,
        weekdays = weekdays.sorted(),
        anchorDay = anchorDay,
        anchorMonth = anchorMonth,
    )

    private fun ScheduleDto.toRule(): ScheduleRule = ScheduleRule(
        windows = if (windows.isEmpty()) {
            listOf(TimeWindow.WHOLE_DAY)
        } else {
            windows.map { window ->
                TimeWindow(
                    startMinute = window.startMinute.coerceIn(0, TimeWindow.MAX_MINUTE),
                    endMinute = window.endMinute.coerceIn(0, TimeWindow.MAX_MINUTE),
                )
            }
        },
        startDate = startDate,
        endDate = endDate,
        repeatType = RepeatType.fromName(repeatType),
        weekdays = weekdays.filter { it in 1..7 }.toSet(),
        anchorDay = anchorDay.coerceIn(1, 31),
        anchorMonth = anchorMonth.coerceIn(1, 12),
    )

    companion object {
        private const val GROUP_BUILTIN = "原生"
        private const val GROUP_CUSTOM = "自建"

        /** 新建任务的默认值，与 `TaskEditUiState()` 保持一致 */
        fun defaultDto(): TaskDto = TaskDto(
            id = 0L,
            title = "",
            sourceKey = SourceType.SCREEN_TIME.name,
            bucket = MetricBucket.DURATION_MINUTES.name,
            threshold = 30.0,
            weight = 1.0,
            remindLevel = RemindLevel.WEAK.name,
            doneRemindLevel = RemindLevel.NONE.name,
            doneToastEnabled = true,
            windowOffsetMinutes = 5,
            ruleId = 0L,
            timeSource = TimeSource.FOLLOW_RULE.name,
            enabled = true,
            schedule = ScheduleDto(
                windows = listOf(WindowDto(0, 23 * 60 + 30)),
                startDate = "",
                endDate = "",
                repeatType = RepeatType.DAILY.name,
                weekdays = emptyList(),
                anchorDay = 1,
                anchorMonth = 1,
            ),
        )
    }
}
