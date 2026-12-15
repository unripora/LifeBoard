package com.lifeboard.app.web

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

/**
 * 插件侧 `ctx.surface.read` 的 Android 实现（阶段 4.4）。
 *
 * 只做转发：把插件的声明式规格交给当前打开的外站容器，并校验该容器属于
 * 发起调用的插件——A 插件不能读 B 插件打开的页面。真正的脚本生成、属性白名单、
 * 结果截断都在 [SiteSurfaceActivity] 里，这里不重复实现。
 *
 * 返回宿主信封 `{"ok":true,"data":[...]}` 或 `{"ok":false,"error":"..."}`，
 * 由 `JsPluginContextBridge` 收敛成 Promise 的 resolve/reject。
 */
object SurfaceReadChannel {

    suspend fun read(pluginId: String, specJson: String): String {
        if (pluginId.isBlank()) return failure("INVALID_STATE", "缺少插件 id")
        val spec = runCatching {
            Json.parseToJsonElement(specJson) as? JsonObject
        }.getOrNull() ?: return failure("INVALID_SPEC", "读取规格不是合法的 JSON 对象")
        return readInternal(pluginId, spec)
    }

    suspend fun hostRead(specJson: String): String {
        val spec = runCatching {
            Json.parseToJsonElement(specJson) as? JsonObject
        }.getOrNull() ?: return failure("INVALID_SPEC", "读取规格不是合法的 JSON 对象")
        return readInternal(null, spec)
    }

    private suspend fun readInternal(expectPluginId: String?, spec: JsonObject): String {
        // WebView 的脚本执行与回调都必须在主线程；await 不阻塞主线程
        return withContext(Dispatchers.Main) {
            val deferred = CompletableDeferred<String>()
            val started = SiteSurfaceActivity.readActive(spec, expectPluginId) { result ->
                deferred.complete(result)
            }
            if (started) return@withContext deferred.await()

            val remote = CompletableDeferred<Pair<Boolean, String?>>()
            val accepted = RemoteSurfaceClient.readActive(expectPluginId, spec.toString()) { ok, payload ->
                remote.complete(ok to payload)
            }
            if (!accepted) {
                return@withContext failure("READ_UNAVAILABLE", "没有可读取的沉浸页，或已触发限流")
            }
            val (ok, payload) = remote.await()
            if (ok && payload != null) payload
            else failure("READ_UNAVAILABLE", "没有可读取的沉浸页，或已触发限流")
        }
    }

    private fun failure(code: String, message: String): String =
        """{"ok":false,"code":"$code","error":"$message"}"""
}
