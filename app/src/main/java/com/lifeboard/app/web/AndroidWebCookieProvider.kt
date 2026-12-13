package com.lifeboard.app.web

import android.webkit.CookieManager
import com.lifeboard.shared.plugin.session.WebCookieProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * [WebCookieProvider] 的 Android 实现：读取沉浸页 WebView 共享的 CookieManager。
 *
 * 宿主所有 WebView 共用同一个 [CookieManager]，因此用户在沉浸页里登录后，
 * 这里读到的就是那份登录态。`getCookie` 只能在主线程调用，统一切到
 * [Dispatchers.Main] 再返回；失败一律按「没有 Cookie」处理，不把异常透给插件。
 */
class AndroidWebCookieProvider : WebCookieProvider {

    override suspend fun cookieOf(origin: String): String {
        if (origin.isBlank()) return ""
        return withContext(Dispatchers.Main) {
            runCatching {
                CookieManager.getInstance().getCookie(origin).orEmpty()
            }.getOrDefault("")
        }
    }
}
