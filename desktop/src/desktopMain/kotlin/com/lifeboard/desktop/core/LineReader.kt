package com.lifeboard.desktop.core

import java.io.InputStream

/**
 * 从标准输入按行读取 NDJSON（Phase 2.1）。
 *
 * - 以 `\n` 分帧，容忍行尾 `\r`；
 * - 单行超过 [maxLineBytes] 时丢弃整行并返回 [Result.TooLong]，由调用方升级为协议故障；
 * - 读完返回 [Result.Eof]。
 *
 * 非 UTF-8 字节交给后续 JSON 解析失败暴露，不在这里静默跳过。
 */
internal class LineReader(
    private val input: InputStream,
    private val maxLineBytes: Int = CoreProtocol.MAX_LINE_BYTES,
) {

    sealed interface Result {
        data class Line(val value: String) : Result
        data class TooLong(val discardedBytes: Long) : Result
        data object Eof : Result
    }

    fun readLine(): Result {        val buffer = ArrayList<Byte>(1024)
        var oversize = false
        var discarded = 0L
        var seenAny = false

        while (true) {
            val b = input.read()
            if (b == -1) {
                return when {
                    !seenAny && buffer.isEmpty() && discarded == 0L -> Result.Eof
                    oversize -> Result.TooLong(discarded)
                    else -> Result.Line(decode(buffer))
                }
            }
            seenAny = true
            if (b == NEWLINE) {
                return if (oversize) {
                    Result.TooLong(discarded)
                } else {
                    Result.Line(decode(buffer))
                }
            }
            if (oversize) {
                discarded++
                continue
            }
            buffer.add(b.toByte())
            if (buffer.size > maxLineBytes) {
                // 超限后不再保留内容，只继续吃到行尾
                oversize = true
                discarded = buffer.size.toLong()
                buffer.clear()
            }
        }
    }

    /** 关闭底层输入，用于从另一线程解除 readLine 阻塞 */
    fun close() {
        runCatching { input.close() }
    }

    private fun decode(bytes: List<Byte>): String {
        val array = ByteArray(bytes.size) { bytes[it] }
        var end = array.size
        if (end > 0 && array[end - 1] == CARRIAGE_RETURN) end--
        return String(array, 0, end, Charsets.UTF_8)
    }

    private companion object {
        const val NEWLINE = '\n'.code
        const val CARRIAGE_RETURN = '\r'.code.toByte()
    }
}
