package com.lifeboard.app.platform

import java.security.SecureRandom

/**
 * Android WebView 桥的访问控制（1.6）。
 *
 * ## 为什么需要它
 *
 * `addJavascriptInterface` 注入的桥对**所有 frame** 可见，插件 iframe 与
 * `srcdoc` 页面同样能拿到 `lifeboardNative`。如果只靠前端不调用，等于没有任何
 * 隔离——一段插件 JS 就能绕开宿主直接调业务桥。而 WebView 也没有提供
 * 「只在主 frame 注入」的开关，所以用一次性令牌 + 文档可信标记做闸门：
 *
 * 1. 每次主页面加载生成新令牌，只在主 frame 注入 `window.__lifeboardBridgeToken`；
 * 2. 插件 iframe 是不透明 origin 且 sandbox，读不到父页面的令牌；
 * 3. 主 frame 导航到外部页面时令牌作废，旧令牌不再可用。
 *
 * 放行条件三者缺一不可（fail-closed），判断本身与 Android 类型无关，便于单测。
 */
object BridgeAccessGuard {

    private const val TOKEN_BYTES = 16

    private val random = SecureRandom()

    /** 32 位十六进制随机串；每次主页面加载换一次 */
    fun newToken(): String {
        val bytes = ByteArray(TOKEN_BYTES)
        random.nextBytes(bytes)
        return bytes.joinToString("") { (it.toInt() and 0xFF).toString(16).padStart(2, '0') }
    }

    /**
     * @param provided 调用方带来的令牌（`lifeboardNative.call` 第一个参数）
     * @param expected 当前主页面生效的令牌；页面未注入时为 null
     * @param trustedDocument 当前顶层文档是否是本应用的入口页
     */
    fun accepts(provided: String?, expected: String?, trustedDocument: Boolean): Boolean {
        if (!trustedDocument) return false
        if (expected.isNullOrBlank()) return false
        return provided == expected
    }
}
