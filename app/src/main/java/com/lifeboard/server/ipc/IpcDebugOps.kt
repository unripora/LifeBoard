package com.lifeboard.server.ipc

import android.content.ContentValues
import android.content.Context
import com.lifeboard.core.ipc.JsonlFallbackQueue
import com.lifeboard.core.ipc.LifeBoardContract
import com.lifeboard.core.ipc.PendingWrite
import com.lifeboard.core.model.SourceType
import com.lifeboard.core.util.Dates
import com.lifeboard.plugin.api.MetricBucket

/**
 * IPC 双通道自检的实际动作（1.2）。
 *
 * 原来写死在 Compose 调试页里；Web 调试页也要用同一套动作，抽出来避免两份实现
 * 在「写哪条指标、怎么回灌」上分叉。调用方负责切到 IO 线程。
 */
object IpcDebugOps {

    /** 主通道：直接经内容提供者插入一条当日屏幕使用时长 */
    fun writeViaProvider(context: Context) {
        MetricWriter.write(
            context,
            LifeBoardContract.PATH_METRIC,
            ContentValues().apply {
                put(LifeBoardContract.COL_SOURCE_TYPE, SourceType.SCREEN_TIME.name)
                put(LifeBoardContract.COL_DATE, Dates.todayString())
                put(LifeBoardContract.COL_BUCKET, MetricBucket.DURATION_MINUTES.name)
                put(LifeBoardContract.COL_VALUE, 1.0)
            },
        )
    }

    /** 兜底通道：直接往 JSONL 队列追加一条手动打卡记录（调用方随后回灌） */
    fun queueFallback(context: Context) {
        JsonlFallbackQueue(MetricWriter.queueFile(context)).append(
            PendingWrite(
                path = LifeBoardContract.PATH_METRIC,
                payload = mapOf(
                    LifeBoardContract.COL_SOURCE_TYPE to SourceType.MANUAL.name,
                    LifeBoardContract.COL_DATE to Dates.todayString(),
                    LifeBoardContract.COL_BUCKET to MetricBucket.COUNT.name,
                    LifeBoardContract.COL_VALUE to 1.0,
                ),
            ),
        )
    }

    /** 状态行：当日数据 + 兜底队列积压行数 */
    fun status(context: Context): List<String> {
        val today = Dates.todayString()
        val out = mutableListOf<String>()
        out += "日期：$today"
        out += "兜底队列积压：${JsonlFallbackQueue(MetricWriter.queueFile(context)).size()} 行"

        val uri = LifeBoardContract.uri(LifeBoardContract.PATH_METRIC)
        var count = 0
        context.contentResolver.query(uri, null, "date = ?", arrayOf(today), null)?.use { c ->
            while (c.moveToNext()) {
                val source = c.getString(c.getColumnIndexOrThrow(LifeBoardContract.COL_SOURCE_TYPE))
                val bucket = c.getString(c.getColumnIndexOrThrow(LifeBoardContract.COL_BUCKET))
                val value = c.getDouble(c.getColumnIndexOrThrow(LifeBoardContract.COL_VALUE))
                out += "  $source / $bucket = $value"
                count++
            }
        }
        if (count == 0) out += "  （无数据）"
        return out
    }
}
