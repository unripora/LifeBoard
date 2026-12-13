package com.lifeboard.app.web

import android.content.Context
import com.lifeboard.shared.plugin.session.OriginSession
import com.lifeboard.shared.plugin.session.WebChallengeProvider

/**
 * [WebChallengeProvider] 的 Android 实现。
 *
 * 只负责把 shared 层的过盾请求转交给 [WebChallengeLauncher]；重试与落库由
 * shared 的 `OriginSessionStore` 负责，这里不重复。
 */
class AndroidWebChallengeProvider(private val context: Context) : WebChallengeProvider {

    override suspend fun ensureSession(origin: String, currentUserAgent: String?): OriginSession? =
        WebChallengeLauncher.launch(context, origin)
}
