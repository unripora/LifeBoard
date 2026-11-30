package com.lifeboard.shared.service

import com.lifeboard.core.schedule.RepeatType
import com.lifeboard.core.schedule.ScheduleRule
import com.lifeboard.core.schedule.TimeWindow
import com.lifeboard.plugin.api.MetricBucket
import com.lifeboard.plugin.api.SourceRef
import com.lifeboard.shared.platform.AppCatalog
import com.lifeboard.shared.platform.RulesBackend
import com.lifeboard.shared.repository.RuleStore
import com.lifeboard.shared.repository.model.CaptureRuleRecord
import com.lifeboard.shared.repository.model.CustomSourceRecord
import com.lifeboard.shared.rules.splitRuleKeywords
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers

/**
 * 规则页与规则编辑页的服务（S3）。
 *
 * ## 为什么直接读写 Store 而不是复用 RulesController
 *
 * `RulesController` 持有协程作用域并通过回调吐 UiState，是给 Compose 用的。
 * 桥方法是「一次请求 → 一次响应」，需要可等待的 `suspend` 函数；
 * 复用控制器会引入一个常驻作用域与状态缓存，Web 端每次刷新都会拿到
 * 旧快照。这里直接 `RuleStore` 读、`RuleStore` 写，读写口径与控制器保持一致。
 *
 * ## 降级
 *
 * 三个依赖都可空（纯测试或未装配面板的环境）：
 * 缺 [ruleStore] 时列表为空、写入一律失败；缺 [backend] 时授权与今日计数为 0；
 * 缺 [appCatalog] 时应用名退回标识符。
 *
 * @param ruleStore 规则与自建源
 * @param backend 授权状态、今日计数、可引用数据源
 * @param appCatalog 应用标识 → 显示名（规则编辑页「选择应用」）
 */
class RulesService(
    private val ruleStore: RuleStore? = null,
    private val backend: RulesBackend? = null,
    private val appCatalog: AppCatalog? = null,
) {

    /** 对应桥方法 `rules.page` */
    suspend fun page(): RulesPageDto = withContext(Dispatchers.Default) {
        val rules = runCatching { ruleStore?.getAllRules() }.getOrNull().orEmpty()
        val sources = selectableSources()
        val sourceMap = sources.associateBy { it.key }
        val counts = loadCounts(rules)
        val labels = rules.map { it.packageName }.distinct().associateWith { labelOf(it) }
        val listener = runCatching { backend?.isNotificationListenerEnabled() }.getOrNull() == true
        val capture = runCatching { backend?.isCaptureServiceEnabled() }.getOrNull() == true

        val groups = rules.groupBy { it.packageName }
            .toList()
            .sortedBy { it.first }
            .map { (packageName, appRules) ->
                RuleAppGroupDto(
                    packageName = packageName,
                    appLabel = labels[packageName] ?: packageName,
                    todayTotal = appRules.sumOf { rule ->
                        counts[rule.sourceName to rule.bucketName] ?: 0.0
                    },
                    rules = appRules.map { rule ->
                        RuleRowDto(
                            id = rule.id,
                            sourceKey = rule.sourceName,
                            sourceName = sourceMap[rule.sourceName]?.displayName ?: rule.sourceName,
                            bucket = rule.bucketName,
                            conditionSummary = summarizeConditions(rule),
                            scheduleSummary = rule.schedule.summary(),
                            todayCount = counts[rule.sourceName to rule.bucketName],
                            enabled = rule.enabled,
                        )
                    },
                )
            }

        RulesPageDto(
            listenerEnabled = listener,
            captureEnabled = capture,
            ruleCount = rules.size,
            enabledCount = rules.count { it.enabled },
            sources = sources.map { it.toOption() },
            groups = groups,
        )
    }

    /** 对应桥方法 `rules.apps` */
    suspend fun apps(): List<RuleAppDto> =
        runCatching { appCatalog?.list() }.getOrNull().orEmpty()
            .map { RuleAppDto(key = it.key, label = it.label, detail = it.detail) }

    /** 对应桥方法 `rules.toggle` */
    suspend fun setEnabled(id: Long, enabled: Boolean): Boolean {
        val store = ruleStore ?: return false
        val rule = runCatching { store.getRule(id) }.getOrNull() ?: return false
        if (rule.enabled == enabled) return true
        return runCatching {
            store.saveRule(rule.copy(enabled = enabled))
            notifyChanged()
            true
        }.getOrDefault(false)
    }

    /** 对应桥方法 `rules.delete` */
    suspend fun delete(id: Long): Boolean {
        val store = ruleStore ?: return false
        return runCatching {
            store.deleteRule(id)
            notifyChanged()
            true
        }.getOrDefault(false)
    }

    /** 对应桥方法 `rules.clearToday` */
    suspend fun clearToday(): Boolean {
        val store = ruleStore ?: return false
        val backend = backend ?: return false
        return runCatching {
            store.getAllRules()
                .map { it.sourceName to it.bucketName }
                .distinct()
                .forEach { (source, bucket) -> backend.clearTodayCount(source, bucket) }
            true
        }.getOrDefault(false)
    }

    /** 对应桥方法 `rules.permissions.refresh` */
    suspend fun permissions(): RulePermissionsDto {
        val listener = runCatching { backend?.isNotificationListenerEnabled() }.getOrNull() == true
        val capture = runCatching { backend?.isCaptureServiceEnabled() }.getOrNull() == true
        return RulePermissionsDto(
            listenerEnabled = listener,
            captureEnabled = capture,
            channelReady = listener || capture,
        )
    }

    /**
     * 对应桥方法 `rules.edit`。
     *
     * `ruleId = 0` 返回新建默认值；[packageName] 非空时预填应用（列表页
     * 「为此应用新增规则」用）。规则不存在时返回一条带 [RuleEditDto.warning]
     * 的空草稿，页面据此提示，而不是整页报错。
     */
    suspend fun edit(ruleId: Long, packageName: String = ""): RuleEditDto {
        val sources = selectableSources()
        val apps = apps()
        val base = blankEdit(
            packageName = packageName,
            sources = sources,
            apps = apps,
        ).copy(appLabel = labelOf(packageName))
        if (ruleId == 0L) return base

        val rule = runCatching { ruleStore?.getRule(ruleId) }.getOrNull()
        if (rule == null) return base.copy(warning = "规则不存在，可能已被删除")
        val resolved = sources.firstOrNull { it.key == rule.sourceName }
        return base.copy(
            id = rule.id,
            packageName = rule.packageName,
            appLabel = labelOf(rule.packageName),
            sourceKey = rule.sourceName,
            bucket = rule.bucketName,
            includeKeywords = rule.includeKeywords,
            excludeKeywords = rule.excludeKeywords,
            timeRegex = rule.timeRegex,
            windows = rule.schedule.effectiveWindows.map { WindowDto(it.startMinute, it.endMinute) },
            startDate = rule.schedule.startDate,
            endDate = rule.schedule.endDate,
            repeatType = rule.schedule.repeatType.name,
            weekdays = rule.schedule.weekdays.sorted(),
            anchorDay = rule.schedule.anchorDay,
            anchorMonth = rule.schedule.anchorMonth,
            dailyOnce = rule.dailyOnce,
            enabled = rule.enabled,
            warning = if (resolved == null) {
                "数据源「${rule.sourceName}」已不可用，请重新选择"
            } else {
                null
            },
        )
    }

    /** 对应桥方法 `rules.save`；校验口径与 `RuleEditUiState.validate` 一致 */
    suspend fun save(request: RuleSaveRequestDto): RuleSaveResultDto {
        val store = ruleStore ?: return RuleSaveResultDto(false, message = "规则存储未装配")
        if (request.packageName.isBlank()) {
            return RuleSaveResultDto(false, message = "先选择要应用")
        }
        if (request.sourceKey.isBlank()) {
            return RuleSaveResultDto(false, message = "先选择数据源")
        }
        if (request.windows.isEmpty()) {
            return RuleSaveResultDto(false, message = "至少保留一个生效时段")
        }
        if (request.startDate.isNotBlank() &&
            request.endDate.isNotBlank() &&
            request.startDate > request.endDate
        ) {
            return RuleSaveResultDto(false, message = "开始日期不能晚于结束日期")
        }
        if (request.repeatType == RepeatType.WEEKLY.name && request.weekdays.isEmpty()) {
            return RuleSaveResultDto(false, message = "每周规则需要选择具体星期")
        }

        return runCatching {
            val id = store.saveRule(request.toRecord())
            notifyChanged()
            RuleSaveResultDto(ok = true, ruleId = id, message = "规则已保存")
        }.getOrElse {
            RuleSaveResultDto(false, message = "保存失败：${it.message ?: "未知错误"}")
        }
    }

    /** 对应桥方法 `rules.source.create` */
    suspend fun createSource(name: String, bucket: String): RuleSourceCreateResultDto {
        val store = ruleStore ?: return RuleSourceCreateResultDto(false, "规则存储未装配")
        val trimmed = name.trim()
        if (trimmed.isEmpty()) {
            return RuleSourceCreateResultDto(false, "数据源名称不能为空")
        }
        val bucketName = MetricBucket.entries.firstOrNull { it.name == bucket }?.name
            ?: MetricBucket.COUNT.name
        return runCatching {
            store.saveCustomSource(
                CustomSourceRecord(displayName = trimmed, bucket = bucketName),
            )
            RuleSourceCreateResultDto(true, "已新建数据源「$trimmed」")
        }.getOrElse {
            RuleSourceCreateResultDto(false, "新建失败：${it.message ?: "未知错误"}")
        }
    }

    // ───────── 内部 ─────────

    private suspend fun selectableSources(): List<SourceRef> =
        runCatching { backend?.selectableSources() }.getOrNull().orEmpty()

    private suspend fun loadCounts(rules: List<CaptureRuleRecord>): Map<Pair<String, String>, Double> {
        val backend = backend ?: return emptyMap()
        return runCatching {
            rules.distinctBy { it.sourceName to it.bucketName }
                .associate { rule ->
                    (rule.sourceName to rule.bucketName) to backend.todayCount(
                        rule.sourceName,
                        rule.bucketName,
                    )
                }
        }.getOrDefault(emptyMap())
    }

    private suspend fun labelOf(key: String): String {
        if (key.isBlank()) return ""
        return runCatching { appCatalog?.label(key) }.getOrNull() ?: key
    }

    private fun blankEdit(
        packageName: String,
        sources: List<SourceRef>,
        apps: List<RuleAppDto>,
    ): RuleEditDto = RuleEditDto(
        id = 0L,
        packageName = packageName,
        appLabel = "",
        sourceKey = "",
        bucket = MetricBucket.FLAG.name,
        includeKeywords = "",
        excludeKeywords = "",
        timeRegex = "",
        windows = listOf(WindowDto(0, TimeWindow.MAX_MINUTE)),
        startDate = "",
        endDate = "",
        repeatType = RepeatType.DAILY.name,
        weekdays = emptyList(),
        anchorDay = 1,
        anchorMonth = 1,
        dailyOnce = true,
        enabled = true,
        sources = sources.map { it.toOption() },
        apps = apps,
    )

    private suspend fun notifyChanged() {
        val backend = backend ?: return
        runCatching { backend.notifyRulesChanged() }
        runCatching { backend.rescheduleReminders() }
    }
}

private fun SourceRef.toOption(): RuleSourceOptionDto = RuleSourceOptionDto(
    key = key,
    displayName = displayName,
    bucket = bucket.name,
    unit = unit,
    isCustom = isCustom,
    isPlugin = isPlugin,
)

/** 条件摘要：与 `RulesScreen.summarizeConditions` 同一套口径 */
private fun summarizeConditions(rule: CaptureRuleRecord): String {
    val parts = mutableListOf<String>()
    val include = splitRuleKeywords(rule.includeKeywords)
    if (include.isNotEmpty()) parts += "含 " + include.joinToString("、")
    val exclude = splitRuleKeywords(rule.excludeKeywords)
    if (exclude.isNotEmpty()) parts += "排除 " + exclude.joinToString("、")
    if (rule.timeRegex.isNotBlank()) parts += "时间格式 ${rule.timeRegex}"
    return if (parts.isEmpty()) "该应用的任何内容都计" else parts.joinToString(" · ")
}

/** 保存入参 → 记录；时间字段与 `RuleEditUiState.toRecord` 保持同一写法 */
private fun RuleSaveRequestDto.toRecord(): CaptureRuleRecord {
    val windows = windows.map { TimeWindow(it.startMinute, it.endMinute) }
        .ifEmpty { listOf(TimeWindow.WHOLE_DAY) }
    val first = windows.first()
    return CaptureRuleRecord(
        id = id,
        packageName = packageName,
        sourceName = sourceKey,
        bucketName = bucket,
        includeKeywords = includeKeywords,
        excludeKeywords = excludeKeywords,
        timeRegex = timeRegex,
        // 旧字段保留并同步第一个时段，未升级的读取方不会读到矛盾数据
        windowStartMinute = first.startMinute,
        windowEndMinute = first.endMinute,
        dailyOnce = dailyOnce,
        enabled = enabled,
        windows = ScheduleRule.encodeWindows(windows),
        startDate = startDate,
        endDate = endDate,
        repeatType = RepeatType.fromName(repeatType).name,
        weekdayMask = ScheduleRule.encodeWeekdays(weekdays.toSet()),
        anchorDay = anchorDay,
        anchorMonth = anchorMonth,
    )
}
