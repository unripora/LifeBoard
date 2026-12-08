package com.lifeboard.app.platform

import android.webkit.WebView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json

/**
 * 沉浸页皮肤的原生注入与清理（M4）。
 *
 * 与桌面 `src-tauri/src/plugins/skin.rs` 同一套语义，但 Android 的
 * `addDocumentStartJavaScript` **同步返回 handler**，没有 200ms 激活预算，
 * 也就不存在「晚到注册」：set 返回 active 时脚本已经注册完成。
 *
 * ## 为什么只注册到主 WebView
 *
 * 沉浸页是主文档里的 iframe；WebView 的 document-start 脚本作用于
 * **本 WebView 内所有匹配 origin 的文档**，包括同源子 frame。按具体 origin
 * 注册即可覆盖 iframe，不需要也不应该给每个 frame 单独注入。
 *
 * ## 线程
 *
 * WebViewCompat 的注入/移除要求 UI 线程；调用方（[com.lifeboard.app.WebShellActivity]）
 * 已切到主线程，这里不再二次切换，也不做跨线程同步。
 */
class AndroidSkinInjector(private val webView: WebView) {

    /** `surface.skin.set` 的返回形状，与桌面/前端契约一致 */
    data class SetOutcome(
        val state: String,
        val safeToNavigate: Boolean,
        val reason: String?,
    )

    /** `surface.skin.clear` 的返回形状 */
    data class ClearOutcome(
        val cleared: Boolean,
        val safeToNavigate: Boolean,
        val reason: String?,
    )

    /** 当前已激活的解析快照；null 表示没有会话 */
    private var activeResolutionId: String? = null
    private var handler: ScriptHandler? = null

    /**
     * 当前系统 WebView 是否支持 document-start 注入。
     *
     * 不支持时不能假装激活：返回 inactive 并按普通页面打开，
     * 与前端对「宿主没有注入能力」的处理保持一致。
     */
    val supported: Boolean = runCatching {
        WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
    }.getOrDefault(false)

    /**
     * 激活一次皮肤会话。
     *
     * 同一 resolutionId 重复调用幂等；换会话时先移除旧注册，
     * 移除失败返回 `cleanup-pending`，不允许在新注册未落地时放行导航。
     */
    fun activate(
        resolutionId: String,
        origin: String,
        script: String?,
        style: String?,
    ): SetOutcome {
        if (!supported) {
            return SetOutcome(
                "inactive",
                true,
                "当前 WebView 不支持 document-start 注入，已按普通页面打开",
            )
        }
        if (activeResolutionId == resolutionId && handler != null) {
            return SetOutcome("active", true, null)
        }
        val previous = removeActive()
        if (!previous.cleared) {
            return SetOutcome("cleanup-pending", false, previous.reason)
        }
        if (origin.isBlank()) {
            return SetOutcome("inactive", true, "页面 origin 缺失，已按普通页面打开")
        }
        return try {
            val registered = WebViewCompat.addDocumentStartJavaScript(
                webView,
                wrapScript(resolutionId, origin, script, style),
                setOf(origin),
            )
            handler = registered
            activeResolutionId = resolutionId
            SetOutcome("active", true, null)
        } catch (t: Throwable) {
            // 注册失败时没有脚本落地，页面可以安全打开；不能标成 cleanup-pending，
            // 那会让前端永远卡在导航门后面
            handler = null
            activeResolutionId = null
            SetOutcome(
                "inactive",
                true,
                "皮肤注册失败，已按普通页面打开：${t.message ?: t.javaClass.simpleName}",
            )
        }
    }

    /**
     * 失效并移除注册；[resolutionId] 为 null 表示清理全部（主文档刷新/销毁自检）。
     *
     * 不认识或已被取代的会话按幂等清理处理：晚到的 clear 不能删掉新会话。
     */
    fun clear(resolutionId: String?): ClearOutcome {
        if (resolutionId != null && activeResolutionId != resolutionId) {
            return ClearOutcome(true, true, null)
        }
        return removeActive()
    }

    /** 随 WebView 销毁或主文档换代清理；返回是否确认移除 */
    fun clearAll(): ClearOutcome = removeActive()

    private fun removeActive(): ClearOutcome {
        val current = handler ?: return ClearOutcome(true, true, null)
        return try {
            // AndroidX WebKit 的移除入口在 handler 上（1.14 没有静态 remove 方法）
            current.remove()
            handler = null
            activeResolutionId = null
            ClearOutcome(true, true, null)
        } catch (t: Throwable) {
            ClearOutcome(
                false,
                false,
                "移除皮肤注册失败：${t.message ?: t.javaClass.simpleName}",
            )
        }
    }

    /**
     * 组装 document-start 包装脚本。
     *
     * 与桌面实现保持同一套保护：
     * 1. 先比对当前文档 origin，不等则直接退出；
     * 2. 再排除宿主自身 origin，避免插件把宿主页面当沉浸页注入；
     * 3. 用 window 标记避免同一文档内重复执行；
     * 4. 插件源码以 JSON 字符串内嵌，只能在前置检查通过后 `eval`，
     *    源码里的引号/反斜杠无法拼出跳出检查的语法。
     */
    private fun wrapScript(
        resolutionId: String,
        origin: String,
        script: String?,
        style: String?,
    ): String {
        val originLiteral = jsonString(origin)
        val scriptLiteral = script?.let(::jsonString) ?: "null"
        val styleLiteral = style?.let(::jsonString) ?: "null"
        val markLiteral = jsonString("__lb_skin_$resolutionId")
        return """
            (() => {
              "use strict";
              try {
                const expected = $originLiteral;
                const hostOrigins = ["http://127.0.0.1:18412", "https://appassets.lifeboard.local", "http://tauri.localhost", "https://tauri.localhost"];
                const current = String((window.location && window.location.origin) || "");
                if (current !== expected) return;
                if (hostOrigins.indexOf(current) >= 0) return;
                const mark = $markLiteral;
                if (window[mark]) return;
                window[mark] = true;
                const styleText = $styleLiteral;
                if (styleText !== null) {
                  const applyStyle = () => {
                    try {
                      if (document.getElementById("lb-skin-style")) return;
                      const el = document.createElement("style");
                      el.id = "lb-skin-style";
                      el.textContent = styleText;
                      (document.head || document.documentElement || document.body).appendChild(el);
                    } catch (error) { console.error("[lifeboard] skin style", error); }
                  };
                  if (document.head || document.documentElement) applyStyle();
                  else document.addEventListener("DOMContentLoaded", applyStyle, { once: true });
                }
                const code = $scriptLiteral;
                if (code !== null && code !== "") (0, eval)(code);
              } catch (error) { console.error("[lifeboard] skin", error); }
            })();
        """.trimIndent()
    }

    private fun jsonString(value: String): String =
        Json.encodeToString(String.serializer(), value)
}
