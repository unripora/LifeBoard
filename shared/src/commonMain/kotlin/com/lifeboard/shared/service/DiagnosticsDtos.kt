package com.lifeboard.shared.service

import kotlinx.serialization.Serializable

/**
 * 通知源调试与 IPC 自检的数据契约（1.2）。
 *
 * 这两块原本是 Android Compose 独占页面，迁到 Web 后由同一套桥方法提供数据，
 * 字段与 Compose 版 `NoticeDebugViewModel` / `IpcDebugScreen` 保持同口径。
 */

/** 原始流水的一行；[matchedSources] 为空表示未命中 */
@Serializable
data class NoticeRawDto(
    val packageName: String,
    val title: String,
    val text: String,
    val matchedSources: String,
    /** epoch 毫秒，前端按本地时区格式化 */
    val postedAt: Long,
)

/** `notice.debug.page` 的返回：两条采集通道的授权状态 + 最近的原始流水 */
@Serializable
data class NoticeDebugPageDto(
    val listenerEnabled: Boolean,
    val accessibilityEnabled: Boolean,
    val raws: List<NoticeRawDto>,
)

/** `notice.match.test` 的结果；[message] 可直接展示 */
@Serializable
data class NoticeMatchResultDto(
    val packageName: String,
    val content: String,
    val matchedSources: List<String>,
    val message: String,
)

/** `app.ipc.debug` 的结果；[available] 为 false 时 [lines] 为空 */
@Serializable
data class IpcDebugDto(
    val available: Boolean,
    val lines: List<String>,
)
