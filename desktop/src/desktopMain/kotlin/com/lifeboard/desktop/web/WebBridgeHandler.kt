package com.lifeboard.desktop.web

import com.lifeboard.shared.bridge.ApplicationBridge
import com.lifeboard.shared.bridge.BridgeJson
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.cef.browser.CefBrowser
import org.cef.browser.CefFrame
import org.cef.callback.CefQueryCallback
import org.cef.handler.CefMessageRouterHandlerAdapter

/**
 * 把 JCEF 的 `cefQuery` 请求接到 M1 的 [ApplicationBridge]（M2）。
 *
 * ## 为什么用 `cefQuery` 而不是注入 `window.lifeboard`
 *
 * `cefQuery` 由 JCEF 在**页面上下文创建时**就注入，任何页面脚本执行前就存在；
 * 而「页面加载完再 `executeJavaScript` 注入」总有竞态——前端可能在注入前
 * 就判断完 `window.lifeboard` 是否存在，然后永久落到浏览器调试用的假桥。
 * 所以桌面端由前端 TS 侧把 `cefQuery` 包成统一的 `call/on`（`web/src/bridge`），
 * 安卓端才用 `addJavascriptInterface` 注入同名对象，两端语义一致。
 *
 * ## 必须异步返回
 *
 * [ApplicationBridge.handle] 是挂起函数（要查库、要扫插件），不能阻塞 CEF 的
 * 消息线程；`onQuery` 立刻返回 true，结果在协程里通过回调送出。
 */
internal class WebBridgeHandler(
    private val bridge: ApplicationBridge,
    private val scope: CoroutineScope,
) : CefMessageRouterHandlerAdapter() {

    override fun onQuery(
        // JCEF 在查不到浏览器对象时会传 null（渲染进程侧发起的查询也可能没有 browser），
        // 桥本身不依赖它，声明成可空避免空指针把整条查询吞掉
        browser: CefBrowser?,
        frame: CefFrame?,
        queryId: Long,
        request: String,
        persistent: Boolean,
        callback: CefQueryCallback,
    ): Boolean {
        scope.launch {
            val (method, params) = parse(request)
            if (method == null) {
                callback.failure(ERR_BAD_REQUEST, "请求缺少 method 字段")
            } else {
                // handle 内部已把异常转成 {ok:false,error:{...}}，不会再抛
                callback.success(bridge.handle(method, params))
            }
        }
        return true
    }

    override fun onQueryCanceled(browser: CefBrowser?, frame: CefFrame?, queryId: Long) = Unit

    /** 解析 `{method, params}`；格式不对时 method 为 null，交给调用方回错误 */
    private fun parse(request: String): Pair<String?, JsonElement?> = runCatching {
        val obj = BridgeJson.parseToJsonElement(request) as? JsonObject
        val method = (obj?.get("method") as? JsonPrimitive)?.contentOrNull
        method to obj?.get("params")
    }.getOrDefault(null to null)

    private companion object {
        /** JSON-RPC 的「请求无效」码，沿用同一语义，前端按数字原样报出 */
        const val ERR_BAD_REQUEST = -32600
    }
}
