package com.lifeboard.shared.rules

import com.lifeboard.shared.repository.model.CaptureRuleRecord
import java.time.LocalDateTime

/**
 * 用户自定义采集规则的匹配引擎。
 *
 * 通知通道、system_server hook 回传、无障碍通道共用同一套判定，避免三处各写一份、
 * 行为不一致。本对象放在 `:shared` 而不是 Android 层：Web 端的「匹配测试」也要
 * 跑同一套逻辑，桌面核心在迁移期同样需要，放在平台层会让每个调用方各自复制。
 *
 * 判定顺序（顺序本身就是防误判设计）：
 * 1. 生效时间：日期范围 → 重复周期 → 时段，全在 `ScheduleRule.isActive` 内
 * 2. 否定词：命中任一即否，「打卡失败」不会被当成打卡
 * 3. 必含词：全部出现才算命中
 * 4. 时间正则：填了才校验
 */
object CaptureRuleMatcher {

    /** 匹配结果，带命中的时间串便于日志排查 */
    data class Result(
        val rule: CaptureRuleRecord,
        val timeText: String?,
    )

    /**
     * 对一条文本内容跑所有规则，返回命中的规则。
     *
     * @param dateTime 事件发生的本地时刻（日期 + 时刻一起传，因为规则可能只在某些日期生效）
     */
    fun match(
        rules: List<CaptureRuleRecord>,
        content: String,
        dateTime: LocalDateTime,
    ): List<Result> {
        if (content.isBlank() || rules.isEmpty()) return emptyList()
        val haystack = content.lowercase()
        return rules.mapNotNull { rule ->
            if (!rule.schedule.isActive(dateTime)) return@mapNotNull null

            val excludes = splitKeywords(rule.excludeKeywords)
            if (excludes.any { haystack.contains(it) }) return@mapNotNull null

            val includes = splitKeywords(rule.includeKeywords)
            if (includes.isNotEmpty() && !includes.all { haystack.contains(it) }) {
                return@mapNotNull null
            }

            val timeText = if (rule.timeRegex.isBlank()) {
                null
            } else {
                runCatching { Regex(rule.timeRegex).find(content)?.value }.getOrNull()
                    ?: return@mapNotNull null
            }
            Result(rule, timeText)
        }
    }

    /**
     * 关键词拆分后转小写。
     *
     * 分隔符与规则列表摘要共用 [splitRuleKeywords]，只在大小写归一上多一步：
     * 显示保留用户原文，匹配时统一小写比较。
     */
    fun splitKeywords(raw: String): List<String> =
        splitRuleKeywords(raw).map { it.lowercase() }
}
