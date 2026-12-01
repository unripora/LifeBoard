package com.lifeboard.shared.platform

/**
 * IPC 双通道自检能力（1.2）。
 *
 * 只有 Android 同时存在「ContentProvider 主通道 + JSONL 兜底队列」，桌面/Docker
 * 没有这条链路，[available] 返回 false，Web 端据此显示「当前平台没有」而不是白屏。
 *
 * 自检动作本身是破坏性的（会写一条指标 / 入队一条记录），只给调试页使用，
 * 不走业务桥的常规读写路径。
 */
interface IpcDebugBackend {

    /** 这一端是否有可自检的 IPC 双通道 */
    val available: Boolean

    /** 当前状态行：当天日期、兜底队列积压、当日指标明细 */
    suspend fun status(): List<String>

    /** 主通道：经 ContentProvider 写入一条，再读回验证 */
    suspend fun writeAndRead()

    /** 兜底通道：写入 JSONL 队列并回灌 */
    suspend fun queueAndFlush()

    companion object {
        /** 没有 IPC 双通道的宿主用它，界面据此显示不可用 */
        val Unavailable: IpcDebugBackend = object : IpcDebugBackend {
            override val available: Boolean = false
            override suspend fun status(): List<String> = emptyList()
            override suspend fun writeAndRead() = Unit
            override suspend fun queueAndFlush() = Unit
        }
    }
}
