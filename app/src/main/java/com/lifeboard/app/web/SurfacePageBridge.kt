package com.lifeboard.app.web

import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import com.lifeboard.app.rust.RustCoreRuntime
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/**
 * 包内页（`lbplugin.localhost`）原生桥 `__lbNativeHost`。
 *
 * 只对包内页注册；方法白名单与前端 `protocol.ts` 对齐：`plugin.action`、
 * `plugin.session.submit`、`http.fetch` 与媒体控制。身份参数由宿主覆写，
 * 页面无法冒用别的插件。业务调用统一交给 Rust 核心，与主界面同一份实现。
 */
class SurfacePageBridge(
    private val scope: CoroutineScope,
    private val pluginId: () -> String,
    private val instanceId: () -> String,
    private val deliverToPage: (String) -> Unit,
) {
    companion object {
        /** 包内页原生桥在 JS 侧的名字 */
        const val NATIVE_HOST = "__lbNativeHost"

        /** 沉浸页允许调用的方法；与 `plugin-iframe/protocol.ts` 对齐（不含扫码） */
        private val PLUGIN_PAGE_METHODS = setOf("plugin.action", "plugin.session.submit", "http.fetch")

        private const val CORE_UNAVAILABLE =
            "{\"ok\":false,\"error\":{\"code\":\"CORE_UNAVAILABLE\",\"message\":\"Rust 核心不可用\"}}"
    }

    /** 注册给 WebView 的 JS 接口对象 */
    val nativeHost: Any = NativeHost()

    private inner class NativeHost {
        @JavascriptInterface
        fun post(payload: String) {
            val message = runCatching {
                Json.parseToJsonElement(payload) as? JsonObject
            }.getOrNull() ?: return
            if ((message["type"] as? JsonPrimitive)?.contentOrNull != "call") return
            val requestId = (message["requestId"] as? JsonPrimitive)?.contentOrNull ?: return
            val method = (message["method"] as? JsonPrimitive)?.contentOrNull ?: return
            val mediaMethod = nativeMediaMethod(method)
            if (mediaMethod != null) {
                val sink = PluginPageRuntime.mediaCall
                if (sink == null) {
                    deliverResult(requestId, false, null, "当前平台不支持媒体播放")
                    return
                }
                val base = message["params"] as? JsonObject ?: JsonObject(emptyMap())
                val withIds = withIdentity(base)
                Handler(Looper.getMainLooper()).post {
                    sink(mediaMethod, withIds) { response -> deliverEnvelope(requestId, response) }
                }
                return
            }
            if (method !in PLUGIN_PAGE_METHODS) {
                deliverResult(requestId, false, null, "该方法不在沉浸页白名单内")
                return
            }
            val params = message["params"]
            scope.launch {
                val response = withContext(Dispatchers.IO) {
                    runCatching { dispatchPluginCall(method, params) }.getOrElse { CORE_UNAVAILABLE }
                }
                val parsed = runCatching {
                    Json.parseToJsonElement(response) as? JsonObject
                }.getOrNull()
                val ok = (parsed?.get("ok") as? JsonPrimitive)?.contentOrNull == "true"
                val result = parsed?.get("result")
                val error = ((parsed?.get("error") as? JsonObject)
                    ?.get("message") as? JsonPrimitive)?.contentOrNull
                deliverResult(requestId, ok, result, error)
            }
        }
    }

    private fun withIdentity(base: JsonObject): JsonObject = JsonObject(
        base + mapOf(
            "pluginId" to JsonPrimitive(pluginId()),
            "instanceId" to JsonPrimitive(instanceId()),
        ),
    )

    /** 交给 Rust 核心执行；参数身份一律由宿主覆盖 */
    private fun dispatchPluginCall(method: String, params: JsonElement?): String {
        if (!RustCoreRuntime.available) return CORE_UNAVAILABLE
        val base = params as? JsonObject ?: JsonObject(emptyMap())
        return RustCoreRuntime.call(method, withIdentity(base).toString()) ?: CORE_UNAVAILABLE
    }

    /** 把页面侧的 `media.*` 映射到宿主 Media3 控制器的方法名 */
    private fun nativeMediaMethod(method: String): String? = when (method) {
        "media.play" -> "media.native.play"
        "media.pause" -> "media.native.pause"
        "media.resume" -> "media.native.resume"
        "media.stop" -> "media.native.stop"
        "media.seek" -> "media.native.seek"
        else -> null
    }

    /** 把控制器返回的信封拆成 result/error，再投给页面 */
    private fun deliverEnvelope(requestId: String, response: String) {
        val parsed = runCatching { Json.parseToJsonElement(response) as? JsonObject }.getOrNull()
        val ok = (parsed?.get("ok") as? JsonPrimitive)?.contentOrNull == "true"
        val result = parsed?.get("result")
        val error = ((parsed?.get("error") as? JsonObject)
            ?.get("message") as? JsonPrimitive)?.contentOrNull
        deliverResult(requestId, ok, result, error)
    }

    private fun deliverResult(
        requestId: String,
        ok: Boolean,
        result: JsonElement?,
        error: String?,
    ) {
        val message = buildJsonObject {
            put("lbf", 1)
            put("ch", "native")
            put("type", "result")
            put("requestId", requestId)
            put("ok", ok)
            put("result", result ?: JsonNull)
            if (error != null) put("error", error)
        }
        deliverToPage(message.toString())
    }

    /** 包内页就绪后补一条 init；proxy/config 暂不支持，按 null 下发 */
    fun sendInit() {
        val message = buildJsonObject {
            put("lbf", 1)
            put("ch", "native")
            put("type", "init")
            put("payload", buildJsonObject {
                put("pluginId", pluginId())
                put("instanceId", instanceId())
                put("title", "")
                put("proxy", JsonNull)
                put("config", JsonNull)
            })
        }
        deliverToPage(message.toString())
    }

    /** 宿主事件转发到包内页（与 iframe 路径的 postMessage 语义一致） */
    fun deliverEvent(event: String, payload: JsonElement?) {
        val message = buildJsonObject {
            put("lbf", 1)
            put("ch", "native")
            put("type", "event")
            put("event", event)
            put("payload", payload ?: JsonNull)
        }
        deliverToPage(message.toString())
    }
}
