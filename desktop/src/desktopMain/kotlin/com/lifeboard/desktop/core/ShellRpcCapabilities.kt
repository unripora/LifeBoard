package com.lifeboard.desktop.core

import com.lifeboard.desktop.platform.DesktopShellCapabilities
import com.lifeboard.shared.platform.DeliveryLevel
import com.lifeboard.shared.platform.FilePicker
import com.lifeboard.shared.platform.NotificationRequest
import com.lifeboard.shared.platform.Notifier
import com.lifeboard.shared.platform.PickedFile
import com.lifeboard.shared.platform.TextFileExporter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import java.io.File
import kotlinx.serialization.json.add

/**
 * 新核心的三项壳能力：全部转成对 Rust 壳的 `host_request`（Phase 2.4）。
 *
 * 只有核心装配会注入它；旧 JCEF/Compose 壳继续用 AWT 实现。
 */
internal class ShellRpcCapabilities(
    private val host: CoreServer,
) : DesktopShellCapabilities {

    private val shellNotifier = ShellNotifier(host)

    override val notifier: Notifier = shellNotifier
    override val filePicker: FilePicker = ShellFilePicker(host)
    override val textExporter: TextFileExporter = ShellTextFileExporter(host)

    /** Rust 收到通知点击后，通过 `control` 把 payload 送回这里 */
    fun deliverClick(payload: String?) {
        shellNotifier.deliverClick(payload)
    }
}

/**
 * [Notifier] 的 RPC 实现。
 *
 * 只把「发/撤/查询权限」转发给壳；三档强度由壳按自身能力如实回报
 * （STRONG / WEAK / NONE），核心不猜测「用户是否真的看到」。
 */
private class ShellNotifier(private val host: CoreServer) : Notifier {

    @Volatile
    private var onClick: ((String?) -> Unit)? = null

    override fun setOnNotificationClick(handler: (payload: String?) -> Unit) {
        onClick = handler
    }

    fun deliverClick(payload: String?) {
        onClick?.invoke(payload)
    }

    override suspend fun notify(request: NotificationRequest): DeliveryLevel {
        val result = runCatching {
            host.hostRequest(
                "shell.notify",
                buildJsonObject {
                    put("id", request.id)
                    put("title", request.title)
                    put("body", request.body)
                    put("channelId", request.channelId)
                    put("important", request.important)
                    put("payload", request.payload?.let { JsonPrimitive(it) } ?: JsonNull)
                },
            )
        }.getOrElse {
            // 壳未响应/失败：如实报 NONE，而不是假装送达
            return DeliveryLevel.NONE
        }
        return when ((result as? JsonObject)?.string("level")) {
            "STRONG" -> DeliveryLevel.STRONG
            "WEAK" -> DeliveryLevel.WEAK
            else -> DeliveryLevel.NONE
        }
    }

    override suspend fun cancel(id: Int) {
        runCatching {
            host.hostRequest("shell.notify.cancel", buildJsonObject { put("id", id) })
        }
    }

    override suspend fun isPermitted(): Boolean = runCatching {
        (host.hostRequest("shell.notify.permitted", buildJsonObject {}) as? JsonPrimitive)?.booleanOrNull
            ?: false
    }.getOrDefault(false)

    override suspend fun openPermissionSettings() {
        runCatching { host.hostRequest("shell.notify.openSettings", buildJsonObject {}) }
    }
}

/** [FilePicker] 的 RPC 实现：壳弹系统选择框，返回绝对路径与展示信息 */
private class ShellFilePicker(private val host: CoreServer) : FilePicker {

    override suspend fun pickFile(mimeTypes: List<String>): PickedFile? {
        val result = runCatching {
            host.hostRequest(
                "shell.file.pick",
                buildJsonObject {
                    putJsonArray("mimeTypes") { mimeTypes.forEach { add(it) } }
                },
            )
        }.getOrNull() ?: return null
        if (result is JsonNull) return null
        val obj = result as? JsonObject ?: return null
        val uri = obj.string("uri") ?: return null
        return PickedFile(
            uri = uri,
            displayName = obj.string("displayName") ?: File(uri).name,
            sizeBytes = (obj["sizeBytes"] as? JsonPrimitive)?.longOrNull ?: 0L,
        )
    }
}

/**
 * [TextFileExporter] 的 RPC 实现。
 *
 * 对话框由壳弹（原生），拿到路径后**由核心写文件**：导出内容不经过 RPC，
 * 避免大文本占满协议行。写盘成功才返回 true。
 */
private class ShellTextFileExporter(private val host: CoreServer) : TextFileExporter {

    override val available: Boolean = true

    override suspend fun export(fileName: String, mimeType: String, content: String): Boolean {
        val result = runCatching {
            host.hostRequest("shell.file.saveDialog", buildJsonObject { put("fileName", fileName) })
        }.getOrNull() ?: return false
        if (result is JsonNull) return false
        val path = (result as? JsonObject)?.string("path") ?: return false
        return withContext(Dispatchers.IO) {
            runCatching {
                val target = File(path)
                target.parentFile?.mkdirs()
                target.writeText(content)
                true
            }.getOrDefault(false)
        }
    }
}

private fun JsonObject.string(key: String): String? =
    (this[key] as? JsonPrimitive)?.contentOrNull
