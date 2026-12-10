package com.lifeboard.server.notice

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * hook 上报广播的来源判定（D.6）。
 *
 * 覆盖四种组合：API 34 起只看 UID 是否为 system_server；旧系统拿不到身份信息，
 * 保持既有放行口径。不依赖 Android 运行时，纯函数直测。
 */
class SystemNoticeSourceTest {

    @Test
    fun `API 34 起只放行 system_server 发来的上报`() {
        assertTrue(SystemNoticeSource.isTrustedReport(1000, 34))
        assertTrue(SystemNoticeSource.isTrustedReport(1000, 36))
    }

    @Test
    fun `API 34 起其它应用 UID 一律丢弃`() {
        assertFalse(SystemNoticeSource.isTrustedReport(10123, 34))
        // root 也不能冒充：hook 只会在 system_server 里跑
        assertFalse(SystemNoticeSource.isTrustedReport(0, 34))
    }

    @Test
    fun `API 34 起拿不到发送方身份时丢弃而不是默认放行`() {
        assertFalse(SystemNoticeSource.isTrustedReport(null, 34))
        assertFalse(SystemNoticeSource.isTrustedReport(SystemNoticeSource.UNKNOWN_UID, 34))
    }

    @Test
    fun `任何系统版本均拒绝无法确认身份的来源`() {
        assertFalse(SystemNoticeSource.isTrustedReport(1000, 33))
        assertFalse(SystemNoticeSource.isTrustedReport(null, 33))
        assertFalse(SystemNoticeSource.isTrustedReport(SystemNoticeSource.UNKNOWN_UID, 29))
        assertFalse(SystemNoticeSource.isTrustedReport(null, 34))
        assertFalse(SystemNoticeSource.isTrustedReport(SystemNoticeSource.UNKNOWN_UID, 36))
    }
}
