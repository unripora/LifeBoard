package com.lifeboard.desktop.web

import com.lifeboard.shared.web.WebAssetPath

/**
 * 桌面壳的资源取用规则（M2）。
 *
 * 路径归一 / MIME / 兜底页都在 [WebAssetPath]（与安卓壳共用）；
 * 这里只保留桌面特有的「从 classpath 读」。
 */
internal object WebAssets {

    /** classpath 下的产物根目录，与 `copyWebDist` 的落点一致 */
    private const val ROOT = "web"

    fun normalizePath(url: String): String = WebAssetPath.normalizePath(url)

    fun mimeType(path: String): String = WebAssetPath.mimeType(path)

    /**
     * 读 classpath 资源。
     *
     * `..` 直接拒绝：虽然请求只来自本地页面，但没有理由给路径穿越留口子。
     */
    fun open(path: String): ByteArray? {
        if (path.contains("..")) return null
        return javaClass.classLoader?.getResourceAsStream("$ROOT$path")?.use { it.readBytes() }
    }

    fun missingBundleHtml(): ByteArray = WebAssetPath.missingBundleHtml()
}
