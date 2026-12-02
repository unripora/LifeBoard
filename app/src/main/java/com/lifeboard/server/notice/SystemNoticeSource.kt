package com.lifeboard.server.notice

/**
 * hook 上报广播的来源判定（D.6）。
 *
 * [SystemNoticeReceiver] 是 exported 接收器：没有权限保护的导出广播，任意应用都能
 * 伪造，因此不能仅凭「收到上报」就认为 Xposed 通道生效。Android 14（API 34）起，
 * 发送方可以主动共享身份，接收器用 `getSentFromUid()` 就能确认这条广播确实来自
 * system_server（UID 1000）。更早的系统版本拿不到发送方身份，只能按旧口径放行。
 *
 * 判定逻辑做成纯函数：不依赖 Android 类型，单元测试可直接覆盖各分支。
 */
object SystemNoticeSource {

    /** system_server 的固定 UID */
    const val SYSTEM_UID = 1000

    /** `BroadcastReceiver.getSentFromUid()` 自该版本起可用 */
    const val SENDER_UID_SINCE_SDK = 34

    /** 发送方未共享身份时的返回值（`Process.INVALID_UID`），这里不引入 Android 依赖 */
    const val UNKNOWN_UID = -1

    /**
     * 这条上报广播是否可信。
     *
     * @param senderUid 发送方 UID；[UNKNOWN_UID] 表示拿不到（发送方未共享身份）
     * @param sdkInt 当前系统版本
     *
     * API 34 起 fail-closed：只有确认为 system_server 才放行，拿不到身份也丢弃，
     * 由通知监听通道兜底；旧系统没有这个信息源，保持既有行为。
     */
    fun isTrustedReport(senderUid: Int?, sdkInt: Int): Boolean {
        if (sdkInt < SENDER_UID_SINCE_SDK) return true
        return senderUid == SYSTEM_UID
    }
}
