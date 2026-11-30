package com.lifeboard.shared.web

/**
 * Web 壳的静态资源规则（M2/M3 共用）。
 *
 * 桌面壳（JCEF `lifeboard://`）与安卓壳（`WebView` 拦截 `https://appassets...`）
 * 加载的是**同一份** `web/dist`，路径归一与 MIME 判定必须一致——
 * 各写一份迟早出现「桌面能跑、安卓白屏」（典型是模块脚本的 MIME 不对）。
 */
object WebAssetPath {

    /**
     * 把请求 URL 映射到资源相对路径。
     *
     * - 根路径（`/`、空）落到 `index.html`
     * - 查询串与 `#` 之后一律丢弃：HashRouter 的路由在 `#` 里，资源服务只看文件路径
     */
    fun normalizePath(url: String): String {
        val afterScheme = url.substringAfter("://", "")
        val slash = afterScheme.indexOf('/')
        val raw = if (slash >= 0) afterScheme.substring(slash) else "/"
        val path = raw.substringBefore('?').substringBefore('#')
        return if (path.isEmpty() || path == "/") "/index.html" else path
    }

    /**
     * 扩展名 → MIME。
     *
     * 文本类型带 `charset=utf-8`：不带时 WebView 会按默认编码解析，中文变乱码。
     */
    fun mimeType(path: String): String =
        when (path.substringAfterLast('.', "").lowercase()) {
            "html", "htm" -> "text/html; charset=utf-8"
            "js", "mjs" -> "text/javascript; charset=utf-8"
            "css" -> "text/css; charset=utf-8"
            "json", "map" -> "application/json; charset=utf-8"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "gif" -> "image/gif"
            "webp" -> "image/webp"
            "ico" -> "image/x-icon"
            "woff" -> "font/woff"
            "woff2" -> "font/woff2"
            "ttf" -> "font/ttf"
            "wasm" -> "application/wasm"
            else -> "application/octet-stream"
        }

    /** 是否按文本（带 charset）返回；二进制资源必须给 null 编码 */
    fun isText(path: String): Boolean {
        val mime = mimeType(path)
        return mime.startsWith("text/") ||
            mime.startsWith("application/json") ||
            mime.startsWith("application/javascript") ||
            mime.startsWith("image/svg")
    }

    /** 去掉参数后的裸 MIME，`WebResourceResponse` / 头字段只认这一段 */
    fun bareMime(path: String): String = mimeType(path).substringBefore(';')

    /**
     * `index.html` 都不存在时的兜底页。
     *
     * 只会在「没构建过前端」时出现。白屏会让人以为壳坏了，
     * 一页写着怎么办的提示至少能自己解决。
     */
    fun missingBundleHtml(): ByteArray = """
        <!doctype html>
        <html lang="zh-CN">
        <head><meta charset="utf-8"><title>LifeBoard</title></head>
        <body style="font-family: system-ui, sans-serif; padding: 40px; line-height: 1.8">
          <h1>前端资源缺失</h1>
          <p>Web 壳需要 <code>web/dist</code> 产物。请在项目根目录执行：</p>
          <pre>cd web
npm install
npm run build</pre>
          <p>然后重新构建应用。</p>
        </body>
        </html>
    """.trimIndent().toByteArray(Charsets.UTF_8)
}
