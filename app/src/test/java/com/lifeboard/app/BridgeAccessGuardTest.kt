package com.lifeboard.app

import com.lifeboard.app.platform.BridgeAccessGuard
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 桥访问控制的负向用例（1.6）。
 *
 * 覆盖「插件 iframe 无令牌」「旧令牌」「外部页面」「页面未注入」四种越权路径，
 * 以及正常主页面放行。用纯函数判定，不依赖 WebView 实例。
 */
class BridgeAccessGuardTest {

    private val token = "0123456789abcdef0123456789abcdef"

    @Test
    fun `主页面令牌一致时放行`() {
        assertTrue(BridgeAccessGuard.accepts(token, token, trustedDocument = true))
    }

    @Test
    fun `没有令牌的调用一律拒绝`() {
        // 插件 iframe / srcdoc 读不到父页面的令牌，传 null 或空串都必须被拒
        assertFalse(BridgeAccessGuard.accepts(null, token, trustedDocument = true))
        assertFalse(BridgeAccessGuard.accepts("", token, trustedDocument = true))
    }

    @Test
    fun `令牌不匹配时拒绝`() {
        val stale = BridgeAccessGuard.newToken()
        assertNotEquals(token, stale)
        assertFalse(BridgeAccessGuard.accepts(stale, token, trustedDocument = true))
    }

    @Test
    fun `页面未注入令牌时拒绝`() {
        assertFalse(BridgeAccessGuard.accepts(token, null, trustedDocument = true))
        assertFalse(BridgeAccessGuard.accepts(token, "", trustedDocument = true))
    }

    @Test
    fun `外部文档即使带令牌也拒绝`() {
        // 外部导航后令牌作废；即便攻击者猜中令牌，文档不可信也不放行
        assertFalse(BridgeAccessGuard.accepts(token, token, trustedDocument = false))
        assertFalse(BridgeAccessGuard.accepts(token, null, trustedDocument = false))
    }

    @Test
    fun `每次生成的令牌是32位十六进制且互不相同`() {
        val first = BridgeAccessGuard.newToken()
        val second = BridgeAccessGuard.newToken()
        assertEquals(32, first.length)
        assertTrue(first.all { it in '0'..'9' || it in 'a'..'f' })
        assertNotEquals(first, second)
    }
}
