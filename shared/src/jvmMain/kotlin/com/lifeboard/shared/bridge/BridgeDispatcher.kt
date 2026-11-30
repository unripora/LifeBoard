package com.lifeboard.shared.bridge

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/** 两端共用的 JSON 配置：宿主返回的字段允许多余项，缺省值照常输出 */
val BridgeJson: Json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
}

/** 一次 dispatch 的结果 */
sealed interface BridgeResponse {

    data class Ok(val result: JsonElement?) : BridgeResponse

    data class Failure(val code: String, val message: String) : BridgeResponse
}

/** 参数不合法。dispatch 会把它转成 [BridgeDispatcher.CODE_INVALID_PARAMS] */
class BridgeParamException(message: String) : Exception(message)

/**
 * 桥方法注册表（M1）。
 *
 * ## 为什么用「方法名 → 处理器」而不是 when 分支
 *
 * 两个壳（JCEF / Android WebView）共用同一张表，新增方法只改一处；
 * 各壳只负责把「字符串 + JSON」递进来、把响应字符串送出去。
 *
 * ## 异常一律转成错误响应
 *
 * 处理器里抛出的任何异常都不能穿到壳层：那会让 JS 侧收到一个空洞的
 * rejected promise，用户看到「点了没反应」。这里统一转成带 code 的结构，
 * 前端可以按 code 展示「方法不存在 / 参数不对 / 处理失败」三类提示。
 * 协程取消例外——那是正常控制流，必须原样抛出。
 */
class BridgeDispatcher {

    private val handlers = LinkedHashMap<String, suspend (JsonElement?) -> JsonElement?>()

    /** 注册一个方法。同名覆盖，便于测试或将来按端替换实现 */
    fun register(method: String, handler: suspend (JsonElement?) -> JsonElement?) {
        handlers[method] = handler
    }

    fun registeredMethods(): Set<String> = handlers.keys.toSet()

    suspend fun dispatch(method: String, params: JsonElement? = null): BridgeResponse {
        val handler = handlers[method]
            ?: return BridgeResponse.Failure(CODE_METHOD_NOT_FOUND, "未知桥方法：$method")
        return try {
            BridgeResponse.Ok(handler(params))
        } catch (e: CancellationException) {
            throw e
        } catch (e: BridgeParamException) {
            BridgeResponse.Failure(CODE_INVALID_PARAMS, e.message ?: "参数不合法")
        } catch (e: Throwable) {
            BridgeResponse.Failure(
                CODE_HANDLER_ERROR,
                e.message ?: e::class.simpleName ?: "处理失败",
            )
        }
    }

    /** 把结果编码成 JS 侧收到的字符串 */
    fun encode(response: BridgeResponse): String = when (response) {
        is BridgeResponse.Ok -> buildJsonObject {
            put("ok", true)
            put("result", response.result ?: JsonNull)
        }.toString()

        is BridgeResponse.Failure -> buildJsonObject {
            put("ok", false)
            put(
                "error",
                buildJsonObject {
                    put("code", response.code)
                    put("message", response.message)
                },
            )
        }.toString()
    }

    companion object {
        const val CODE_METHOD_NOT_FOUND = "METHOD_NOT_FOUND"
        const val CODE_INVALID_PARAMS = "INVALID_PARAMS"
        const val CODE_HANDLER_ERROR = "HANDLER_ERROR"
    }
}

/** 取必填的字符串参数。缺字段或类型不对都抛 [BridgeParamException] */
internal fun JsonElement?.requireString(name: String): String {
    val obj = this as? JsonObject ?: throw BridgeParamException("参数必须是 JSON 对象")
    val value = obj[name] as? JsonPrimitive
        ?: throw BridgeParamException("缺少参数：$name")
    if (!value.isString) throw BridgeParamException("参数类型错误：$name 应为字符串")
    return value.content
}

/** 取可选的字符串参数。缺字段、非字符串或空白一律视为 null */
internal fun JsonElement?.optionalString(name: String): String? {
    val obj = this as? JsonObject ?: return null
    val value = obj[name] as? JsonPrimitive ?: return null
    if (!value.isString) return null
    return value.content.takeIf { it.isNotBlank() }
}

/** 取必填的整型参数 */
internal fun JsonElement?.requireInt(name: String): Int {
    val obj = this as? JsonObject ?: throw BridgeParamException("参数必须是 JSON 对象")
    val value = obj[name] as? JsonPrimitive
        ?: throw BridgeParamException("缺少参数：$name")
    return value.intOrNull ?: throw BridgeParamException("参数类型错误：$name 应为整数")
}

/** 取必填的长整型参数（taskId 等主键用 Long，避免 32 位溢出） */
internal fun JsonElement?.requireLong(name: String): Long {
    val obj = this as? JsonObject ?: throw BridgeParamException("参数必须是 JSON 对象")
    val value = obj[name] as? JsonPrimitive
        ?: throw BridgeParamException("缺少参数：$name")
    return value.longOrNull ?: throw BridgeParamException("参数类型错误：$name 应为整数")
}

/** 取可选的长整型参数。缺字段或类型不对返回 null */
internal fun JsonElement?.optionalLong(name: String): Long? {
    val obj = this as? JsonObject ?: return null
    val value = obj[name] as? JsonPrimitive ?: return null
    return value.longOrNull
}

/** 取必填的对象参数，交给 `BridgeJson.decodeFromJsonElement` 反序列化 */internal fun JsonElement?.requireObject(name: String): JsonObject {
    val obj = this as? JsonObject ?: throw BridgeParamException("参数必须是 JSON 对象")
    return obj[name] as? JsonObject ?: throw BridgeParamException("缺少参数：$name")
}

/** 取必填的布尔参数 */
internal fun JsonElement?.requireBoolean(name: String): Boolean {
    val obj = this as? JsonObject ?: throw BridgeParamException("参数必须是 JSON 对象")
    val value = obj[name] as? JsonPrimitive
        ?: throw BridgeParamException("缺少参数：$name")
    return value.booleanOrNull ?: throw BridgeParamException("参数类型错误：$name 应为布尔值")
}
