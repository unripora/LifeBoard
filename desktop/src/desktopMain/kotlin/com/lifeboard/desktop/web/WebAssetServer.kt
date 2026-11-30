package com.lifeboard.desktop.web

import com.lifeboard.shared.web.WebAssetPath
import com.sun.net.httpserver.HttpServer
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.concurrent.Executors

/**
 * 桌面壳的静态资源服务（M10 修复）：本机回环 HTTP。
 *
 * ## 为什么不用 `lifeboard://` 自定义 scheme
 *
 * JCEF 135 的 `CefResourceHandler` 能把字节交给 CEF（Network 域能看到
 * 200 与 `Content-Type: text/html`），但渲染进程仍把 HTML 当纯文本显示——
 * DOM 被包进 `<pre>`，React 永远挂不上。同一份产物在安卓 WebView 与普通
 * 浏览器里正常，问题只出在桌面壳这一层胶水。
 *
 * 回环 HTTP 没有这层胶水，页面与资源的加载行为与浏览器一致；只监听
 * 127.0.0.1、端口交给系统分配，不对外暴露。
 */
internal class WebAssetServer {

    private val server: HttpServer = HttpServer.create(
        InetSocketAddress(InetAddress.getLoopbackAddress(), 0),
        0,
    )

    /** 页面入口；端口在构造时由系统分配，因此这里总是可用的 */
    val startUrl: String
        get() = "http://127.0.0.1:${server.address.port}/index.html"

    init {
        server.createContext("/") { exchange ->
            try {
                // 复用共用的路径归一：`/` → index.html，查询串与 `#` 之后丢弃
                val path = WebAssetPath.normalizePath("http://127.0.0.1${exchange.requestURI}")
                val bytes = WebAssets.open(path)
                val found = bytes != null
                val body = when {
                    bytes != null -> bytes
                    // 入口都不存在 = 前端从未构建过，给指引而不是白屏
                    path == "/index.html" -> WebAssets.missingBundleHtml()
                    else -> "Not Found: $path".toByteArray(Charsets.UTF_8)
                }
                val mime = if (found) WebAssets.mimeType(path) else "text/plain; charset=utf-8"
                exchange.responseHeaders.add("Content-Type", mime)
                // 产物随应用一起升级，不做协商缓存，避免旧页面配新资源
                exchange.responseHeaders.add("Cache-Control", "no-store")
                exchange.sendResponseHeaders(if (found) 200 else 404, body.size.toLong())
                exchange.responseBody.write(body)
            } finally {
                exchange.close()
            }
        }
        server.executor = Executors.newFixedThreadPool(2) { runnable ->
            Thread(runnable, "web-assets").apply { isDaemon = true }
        }
        server.start()
    }

    fun stop() {
        server.stop(0)
    }
}
