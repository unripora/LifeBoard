package com.lifeboard.app.web

import android.net.Uri
import android.net.http.SslError
import android.webkit.SslErrorHandler
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * 沉浸页 WebViewClient：
 * - 顶层导航限制在初始站点及子域，其余 http(s) 交给系统浏览器；
 * - 包内页资源复用 [PluginPageServer]；
 * - SSL 错误仅放行本地 ECH 代理签发且主机名匹配的叶子证书；
 * - 页面加载完成回调给控制器做桥初始化/事件上报。
 */
class SurfaceWebClient(
    private val overrideNavigation: (Uri) -> Boolean,
    private val allowLocalEchCertificate: (SslError) -> Boolean,
    private val onPageFinishedCallback: (String) -> Unit,
) : WebViewClient() {

    override fun shouldOverrideUrlLoading(
        view: WebView,
        request: WebResourceRequest,
    ): Boolean {
        // 只拦顶层导航；子 frame 由页面自己决定，拦了会破坏嵌入内容
        if (!request.isForMainFrame) return false
        return overrideNavigation(request.url)
    }

    override fun shouldInterceptRequest(
        view: WebView,
        request: WebResourceRequest,
    ): WebResourceResponse? {
        val uri = request.url
        // 包内页资源：与主界面共用同一套路径/白名单/注入规则
        if (uri.scheme == "http" && PluginWebPath.isPluginHost(uri.host)) {
            return PluginPageServer.serve(uri.path)
        }
        return null
    }

    override fun onReceivedSslError(
        view: WebView,
        handler: SslErrorHandler,
        error: SslError,
    ) {
        if (allowLocalEchCertificate(error)) {
            handler.proceed()
            return
        }
        super.onReceivedSslError(view, handler, error)
    }

    override fun onPageFinished(view: WebView, url: String) {
        super.onPageFinished(view, url)
        onPageFinishedCallback(url)
    }

    @Deprecated("Android 7 以下没有 WebResourceRequest")
    override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean =
        overrideNavigation(Uri.parse(url))
}
