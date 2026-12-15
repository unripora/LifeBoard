package com.lifeboard.app.platform

/** 进程边界判断：只有主进程可以启动 Rust 核心、插件扫描、迁移和调度。 */
object AppProcess {
    fun isMainProcess(processName: String?, packageName: String): Boolean =
        processName != null && processName == packageName
}
