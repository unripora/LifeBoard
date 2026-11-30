package com.lifeboard.shared.service

import com.lifeboard.shared.platform.AppInfo
import com.lifeboard.shared.platform.TextFileExporter
import com.lifeboard.shared.repository.LogStore
import com.lifeboard.shared.repository.model.AppLogRecord
import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * 运行日志页的服务层（M5d）。
 *
 * 直接复用 [LogStore] 与 [TextFileExporter]，不复用 `LogViewModel`：
 * ViewModel 暴露的是为 Compose 组装好的分页与防抖状态，Web 端只需要
 * 「取一页」「导出」「清空」三个动作，防抖与合并放在前端更合适。
 *
 * ## 分页口径
 *
 * `total` 沿用 Compose 的 `countAppLogs()`（库内总量，不随筛选变化），
 * `hasMore` 用 `offset + 本页条数 < total` 判断。筛选状态下可能多请求一页空结果，
 * 前端拿到空数组后自行把 `hasMore` 置 false。
 *
 * ## 未装配
 *
 * 没有日志库时返回空页而不是抛异常，日志子页据此显示「还没有日志」。
 */
class LogService(
    private val store: LogStore? = null,
    private val info: AppInfo,
    private val exporter: TextFileExporter? = null,
) {

    /** 对应桥方法 `log.page` */
    suspend fun page(level: String?, query: String?, limit: Int, offset: Int): LogPageDto {
        val logStore = store ?: return LogPageDto(emptyList(), 0, false, false)
        val size = limit.coerceIn(1, PAGE_MAX)
        val start = offset.coerceAtLeast(0)
        val records = logStore.pageAppLogs(
            level = level.orEmpty(),
            query = query.orEmpty().trim(),
            limit = size,
            offset = start,
        )
        val total = logStore.countAppLogs()
        return LogPageDto(
            records = records.map { it.toDto() },
            total = total,
            hasMore = start + records.size < total,
            exportAvailable = exporter?.available == true,
        )
    }

    /**
     * 对应桥方法 `log.export`。
     *
     * 导出当前筛选条件下的**全部**日志（上限 [EXPORT_LIMIT]），
     * 不只导出眼前一页：用户点导出是想把完整情况发给别人看。
     */
    suspend fun export(level: String?, query: String?): ActionResultDto {
        val logStore = store ?: return ActionResultDto(false, "当前环境没有日志存储")
        val target = exporter
        if (target == null || !target.available) {
            return ActionResultDto(false, "当前平台不支持导出")
        }
        val records = logStore.pageAppLogs(
            level = level.orEmpty(),
            query = query.orEmpty().trim(),
            limit = EXPORT_LIMIT,
            offset = 0,
        )
        val ok = target.export(
            fileName = "LifeBoard_日志_${LocalDate.now()}.log",
            mimeType = "text/plain",
            content = buildExportText(records, level, query),
        )
        return ActionResultDto(ok, if (ok) "日志已导出" else "已取消导出")
    }

    /** 对应桥方法 `log.clear`。与 Compose 一致：日志与插件快照一起清 */
    suspend fun clear(): ActionResultDto {
        val logStore = store ?: return ActionResultDto(false, "当前环境没有日志存储")
        logStore.clearAppLogs()
        logStore.clearPluginSnapshots()
        return ActionResultDto(true, "已清空日志与插件快照")
    }

    /** 头部带环境信息：脱离应用之后，看日志的人只有这一段能判断现场 */
    private fun buildExportText(
        records: List<AppLogRecord>,
        level: String?,
        query: String?,
    ): String = buildString {
        appendLine("# LifeBoard 运行日志")
        appendLine("# 版本: ${info.versionName} (${info.packageId})")
        appendLine("# 系统: ${info.osDescription}")
        appendLine("# 设备: ${info.deviceDescription}")
        appendLine("# 导出时间: ${info.nowForExport()}")
        appendLine("# 筛选: 级别=${levelLabel(level)} 关键字=${query?.trim().orEmpty().ifBlank { "无" }}")
        appendLine("# 条数: ${records.size}")
        appendLine()
        records.forEach { record ->
            appendLine(
                "${EXPORT_TIME_FORMAT.format(
                    Instant.ofEpochMilli(record.time).atZone(ZoneId.systemDefault()),
                )} ${record.level.padEnd(5)} ${record.tag}: ${record.message}",
            )
            if (record.location.isNotBlank()) appendLine("    位置: ${record.location}")
        }
    }

    /** 级别筛选值 → 中文标签，与 `LogLevelFilter` 一致 */
    private fun levelLabel(level: String?): String = when (level) {
        "DEBUG" -> "调试"
        "INFO" -> "信息"
        "WARN" -> "警告"
        "ERROR" -> "错误"
        else -> "全部"
    }

    private fun AppLogRecord.toDto(): LogRecordDto = LogRecordDto(
        id = id,
        level = level,
        tag = tag,
        location = location,
        message = message,
        time = time,
    )

    companion object {
        /** 单页上限：与 `LogViewModel.PAGE_SIZE` 一致 */
        const val PAGE_MAX = 500

        /** 导出上限，与 `LogViewModel.EXPORT_LIMIT` 一致 */
        const val EXPORT_LIMIT = 5_000

        /** 毫秒是排障必需——同一秒内连续几条日志，没有毫秒看不出先后 */
        private val EXPORT_TIME_FORMAT: DateTimeFormatter =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss.SSS")
    }
}

/** 一条日志。[time] 为 epoch 毫秒，由前端按本地时区格式化 */
@Serializable
data class LogRecordDto(
    val id: Long,
    val level: String,
    val tag: String,
    val location: String,
    val message: String,
    val time: Long,
)

/** `log.page` 的返回结构 */
@Serializable
data class LogPageDto(
    val records: List<LogRecordDto>,
    /** 库内总量（不随筛选变化），与 Compose 口径一致 */
    val total: Int,
    val hasMore: Boolean,
    /** 导出按钮是否该画出来 */
    val exportAvailable: Boolean,
)
