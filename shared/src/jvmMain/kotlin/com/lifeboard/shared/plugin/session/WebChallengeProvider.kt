package com.lifeboard.shared.plugin.session

/**
 * 平台侧的「过盾」能力注入点。
 *
 * ## 为什么放在 shared 层
 *
 * shared 需要触发过盾，但不能依赖 Android 的 WebView；这里只声明能力契约，
 * 由平台（Android）实现：弹出内置 WebView 让用户通过挑战，返回拿到的新会话。
 * shared 侧只负责「判定挑战 → 调 provider → 落库 → 重试一次」的编排。
 *
 * ## 返回值语义
 *
 * - 拿到新会话：返回带 cookie/UA 的 [OriginSession]
 * - 用户取消、过盾失败或平台不支持：返回 null（调用方原样交出 403，不抛异常）
 */
fun interface WebChallengeProvider {
    /**
     * 确保该 origin 有一份可用的会话。
     *
     * @param origin 目标 origin（`scheme://host[:port]`）
     * @param currentUserAgent 当前请求实际使用的 UA，平台过盾时应复用它，
     *   否则拿到的 clearance 与后续请求对不上
     */
    suspend fun ensureSession(origin: String, currentUserAgent: String?): OriginSession?
}
