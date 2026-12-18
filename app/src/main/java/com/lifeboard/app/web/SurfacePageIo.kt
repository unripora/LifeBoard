package com.lifeboard.app.web

import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/**
 * 沉浸页与页面内容的只读交互：声明式读取与同源 GET 取数。
 *
 * 页面脚本、属性白名单、大小限制与超时都在这里，宿主注册表只做归属校验与限流。
 * 外站页通过 `__lbJsonFetchHost` 把异步 fetch 结果推回宿主；包内页不注册该通道。
 */
class SurfacePageIo(
    private val webView: WebView,
    private val siteHost: () -> String,
    private val scope: CoroutineScope,
) {
    companion object {
        /** 外站页取数通道在 JS 侧的名字（只用于回传同源 GET 的结果） */
        const val JSON_FETCH_HOST = "__lbJsonFetchHost"

        /** 单次读取结果上限，超限直接报错而不是截断成半截 JSON */
        const val READ_MAX_BYTES = 64 * 1024

        /** 同源 GET 响应上限，超限报错而不是截断成半截 JSON */
        private const val JSON_MAX_BYTES = 512 * 1024

        /** 同源 GET 超时：超过即报错，插件据此回退 */
        private const val JSON_TIMEOUT_MS = 15_000L

        /**
         * 把页面回传的原始响应收敛成宿主信封。
         *
         * 页面只回 `{ok, status, text}`（text 是站点原始响应体）；这里判断：
         * 非 2xx 一律报错并带上状态码，方便插件区分「没登录（401/403）」与「真的出错」；
         * 2xx 直接把 text 当 JSON 下发，解析不了也原样给，插件自己决定怎么处理。
         */
        fun decodeJsonFetch(raw: String): String {
            val parsed = runCatching {
                Json.parseToJsonElement(raw) as? JsonObject
            }.getOrNull() ?: return """{"ok":false,"error":"页面返回了无法解析的结果"}"""
            val ok = (parsed["ok"] as? JsonPrimitive)?.contentOrNull == "true"
            val status = (parsed["status"] as? JsonPrimitive)?.contentOrNull?.toIntOrNull() ?: 0
            val text = (parsed["text"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            if (!ok || status !in 200..299) {
                val reason = if (status > 0) "HTTP $status" else text.take(200)
                return buildJsonObject {
                    put("ok", false)
                    put("error", "页面取数失败（$reason）")
                }.toString()
            }
            if (text.toByteArray(Charsets.UTF_8).size > JSON_MAX_BYTES) {
                return """{"ok":false,"error":"页面返回数据过大"}"""
            }
            val element = runCatching { Json.parseToJsonElement(text) }.getOrNull()
                ?: return """{"ok":false,"error":"页面返回的不是 JSON"}"""
            return buildJsonObject {
                put("ok", true)
                put("data", element)
            }.toString()
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val jsonPending =
        java.util.concurrent.ConcurrentHashMap<String, (String) -> Unit>()
    private val jsonTokenSeq = java.util.concurrent.atomic.AtomicLong(0)

    /** 注册给 WebView 的 JS 接口对象 */
    val jsonFetchHost: Any = JsonFetchHost()

    private inner class JsonFetchHost {
        @JavascriptInterface
        fun report(token: String, payload: String) {
            val pending = jsonPending.remove(token) ?: return
            pending(java.net.URLDecoder.decode(payload, "UTF-8"))
        }
    }

    /**
     * 执行一次声明式读取。
     *
     * `waitFor` 存在时先等节点出现（最多 3s，200ms 一次），再提取；超时按空结果返回，
     * 不阻塞调用方。结果由页面里的脚本序列化成 JSON，这里只做长度与错误收敛。
     */
    fun readPage(spec: JsonObject, callback: (String) -> Unit) {
        val script = buildReadScript(spec)
        fun run() {
            webView.evaluateJavascript(script) { raw ->
                val text = raw?.let { value ->
                    runCatching { Json.decodeFromString(String.serializer(), value) }.getOrNull()
                }.orEmpty()
                when {
                    text.isEmpty() -> callback("{\"ok\":false,\"error\":\"READ_FAILED\"}")
                    text.length > READ_MAX_BYTES -> callback("{\"ok\":false,\"error\":\"READ_TOO_LARGE\"}")
                    else -> callback(text)
                }
            }
        }
        val waitFor = (spec["waitFor"] as? JsonPrimitive)?.contentOrNull
        if (waitFor.isNullOrBlank()) {
            run()
            return
        }
        scope.launch {
            var waited = 0
            val literal = Json.encodeToString(String.serializer(), waitFor)
            while (waited < 3000) {
                val found = kotlinx.coroutines.CompletableDeferred<Boolean>()
                webView.evaluateJavascript(
                    "!!document.querySelector($literal)",
                ) { value -> found.complete(value == "true") }
                if (found.await()) break
                delay(200)
                waited += 200
            }
            run()
        }
    }

    /** 生成读取脚本；属性只读白名单内字段，文本统一截断到 4096 字符 */
    private fun buildReadScript(spec: JsonObject): String {
        val specJson = Json.encodeToString(JsonObject.serializer(), spec)
        return """
            (function(){
              try {
                var spec = $specJson;
                var SAFE_ATTR = /^(href|src|title|alt|datetime|data-[a-z0-9_-]+)$/i;
                function pick(root, field) {
                  if (!field) return null;
                  var el = field.selector ? root.querySelector(field.selector) : root;
                  if (!el) return null;
                  if (field.attr) {
                    if (!SAFE_ATTR.test(field.attr)) return null;
                    return el.getAttribute(field.attr);
                  }
                  return String(el.innerText || el.textContent || '').trim().slice(0, 4096);
                }
                var nodes = document.querySelectorAll(spec.selector || 'body');
                var limit = Math.min(Number(spec.limit) || 20, 100);
                var fields = spec.fields || {};
                var out = [];
                for (var i = 0; i < nodes.length && out.length < limit; i++) {
                  var item = {};
                  for (var key in fields) item[key] = pick(nodes[i], fields[key]);
                  out.push(item);
                }
                return JSON.stringify({ ok: true, data: out });
              } catch (error) {
                return JSON.stringify({ ok: false, error: String((error && error.message) || error) });
              }
            })()
        """.trimIndent()
    }

    /**
     * 在当前页面上下文里执行一次同源 GET，把响应文本交回调用方。
     *
     * `evaluateJavascript` 只能拿到同步返回值，Promise 结果必须经
     * `__lbJsonFetchHost.report(token, payload)` 异步推回宿主。
     */
    fun runJsonFetch(url: String, callback: (String) -> Unit) {
        val host = Uri.parse(url).host?.lowercase().orEmpty()
        val current = siteHost()
        if (host.isEmpty() || !(host == current || host.endsWith(".$current"))) {
            // 二次防线：即使上层漏校验，也只允许本容器的站点及其子域
            callback("""{"ok":false,"error":"只能读取当前站点的数据"}""")
            return
        }
        val token = "json#${jsonTokenSeq.incrementAndGet()}"
        val done = java.util.concurrent.atomic.AtomicBoolean(false)
        val finish: (String) -> Unit = { raw ->
            if (done.compareAndSet(false, true)) {
                jsonPending.remove(token)
                main.post { callback(raw) }
            }
        }
        jsonPending[token] = finish
        scope.launch {
            delay(JSON_TIMEOUT_MS)
            if (!done.get()) finish("""{"ok":false,"error":"页面取数超时"}""")
        }
        val urlLiteral = Json.encodeToString(String.serializer(), url)
        val tokenLiteral = Json.encodeToString(String.serializer(), token)
        val script = """
            (function(){
              var token = $tokenLiteral;
              var report = function (data) {
                try {
                  window.__lbJsonFetchHost.report(token, encodeURIComponent(JSON.stringify(data)));
                } catch (e) { /* 通道已销毁，忽略 */ }
              };
              try {
                fetch($urlLiteral, {
                  method: 'GET',
                  credentials: 'include',
                  headers: { 'Accept': 'application/json' }
                }).then(function (res) {
                  return res.text().then(function (text) {
                    report({ ok: res.ok, status: res.status, text: text });
                  });
                }).catch(function (error) {
                  report({ ok: false, status: 0, text: String((error && error.message) || error) });
                });
              } catch (error) {
                report({ ok: false, status: 0, text: String((error && error.message) || error) });
              }
            })()
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    /** 页面销毁时把未回结果的取数请求收敛成失败，避免插件 Promise 悬空 */
    fun failPending(reason: String) {
        val raw = """{"ok":false,"status":0,"text":"$reason"}"""
        val keys = jsonPending.keys.toList()
        keys.forEach { key -> jsonPending.remove(key)?.invoke(raw) }
    }
}
