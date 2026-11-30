package com.lifeboard.desktop.core

import java.io.OutputStream

/**
 * 协议专用写端（Phase 2.1）。
 *
 * 必须包住「重定向之前保存的原始 stdout」，不能引用 `System.out`：
 * `CoreMain` 会把 `System.out` 重定向到 stderr 以吸收普通日志，
 * 协议行若复用同一个 PrintStream 就会被日志污染。
 *
 * 写操作按整行串行 + 立即 flush；不允许在等待响应时持有写锁。
 */
internal class ProtocolWriter(private val out: OutputStream) {

    private val lock = Any()

    fun writeLine(line: String) {
        val bytes = (line + "\n").toByteArray(Charsets.UTF_8)
        synchronized(lock) {
            out.write(bytes)
            out.flush()
        }
    }

    fun close() {
        runCatching { out.flush() }
        runCatching { out.close() }
    }
}
