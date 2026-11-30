package com.lifeboard.desktop.core

import com.lifeboard.shared.bridge.BridgeJson
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * 双向 NDJSON 协议常量与信封工具（Phase 2.1）。
 *
 * 每行一个 JSON 对象，UTF-8。方向固定：
 * - Rust → 核心：`request`（业务桥）、`control`（生命周期）、`response`（host_request 的应答）
 * - 核心 → Rust：`response`（业务应答）、`host_request`（原生能力）、`event`（业务事件）、`control`（core.ready 等）
 *
 * 协议不做「跳过非 JSON 行」的容错：任何污染都是故障，必须可见。
 */
internal object CoreProtocol {

    const val VERSION = 1

    const val TYPE_REQUEST = "request"
    const val TYPE_RESPONSE = "response"
    const val TYPE_HOST_REQUEST = "host_request"
    const val TYPE_EVENT = "event"
    const val TYPE_CONTROL = "control"

    /** 核心 bootstrap 完成、业务可服务（核心 → Rust） */
    const val OP_CORE_READY = "core.ready"

    /** 有序退出（Rust → 核心） */
    const val OP_SHUTDOWN = "shutdown"

    /** 用户点击通知（Rust → 核心） */
    const val OP_NOTIFICATION_CLICK = "notification.click"

    /** 单行上限：初值 16 MiB，随后用真实插件页/日志导出夹具校准 */
    const val MAX_LINE_BYTES = 16 * 1024 * 1024

    /** 就绪前业务请求排队上限 */
    const val MAX_QUEUED_REQUESTS = 64

    /** 普通业务请求初始超时 */
    const val DEFAULT_REQUEST_TIMEOUT_MS = 30_000L

    /** 文件对话框等待用户操作，单独给较长预算 */
    const val DIALOG_TIMEOUT_MS = 10 * 60_000L

    /** 文件对话框类原生能力的方法前缀 */
    const val HOST_FILE_PREFIX = "shell.file."
}

/** 解析后的一条业务请求 */
internal data class CoreRequest(
    val id: String,
    val method: String,
    val params: JsonElement?,
)

/** 把一行文本解析成 JSON 对象；非法返回 null，由调用方升级为协议故障 */
internal fun parseJsonObject(raw: String): JsonObject? = runCatching {
    BridgeJson.parseToJsonElement(raw) as? JsonObject
}.getOrNull()

/** 把一个 JSON 对象编码成单行文本（不带换行） */
internal fun encodeLine(obj: JsonObject): String = obj.toString()

/** host_request 收到错误应答时抛出的异常 */
internal class HostRequestException(
    val code: String,
    message: String,
) : Exception(message)
