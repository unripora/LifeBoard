package com.lifeboard.server.plugin.js

import com.lifeboard.app.rust.RustCoreRuntime
import com.lifeboard.shared.plugin.js.PluginTaskBridge
import org.json.JSONObject

/**
 * 把 Kotlin 任务驱动写入 Rust 任务表。
 *
 * 走通用桥方法 `app.task.*` 而不是新增 UniFFI 导出：任务表本来就在 Rust
 * `background` 里，桥方法已经能读写，无需再生成一版绑定。
 *
 * Rust 核心未启动时 `start` 抛错，`ctx.task.run`
 * 会如实失败，插件回退到详情页进度环——不伪造「任务已启动」。
 */
internal object AndroidPluginTaskBridge : PluginTaskBridge {

    private fun call(method: String, params: JSONObject): JSONObject {
        val raw = RustCoreRuntime.call(method, params.toString())
            ?: throw IllegalStateException("Rust 核心未启动，后台任务不可用")
        val envelope = JSONObject(raw)
        if (!envelope.optBoolean("ok", false)) {
            val error = envelope.optJSONObject("error")
            val message = error?.optString("message").orEmpty()
            throw IllegalStateException(message.ifBlank { "后台任务调用失败" })
        }
        return envelope.optJSONObject("result") ?: JSONObject()
    }

    override fun start(title: String, detail: String, pluginId: String): Long {
        val params = JSONObject().put("title", title).put("detail", detail)
        // 归属插件：Rust 侧据此在任务运行期间拒绝卸载/停用/覆盖安装
        if (pluginId.isNotBlank()) params.put("pluginId", pluginId)
        val id = call("app.task.start", params).optLong("taskId", 0L)
        if (id <= 0L) throw IllegalStateException("后台任务未返回任务 id")
        return id
    }

    override fun progress(id: Long, detail: String) {
        runCatching {
            call("app.task.progress", JSONObject().put("taskId", id).put("detail", detail))
        }
    }

    override fun finish(id: Long, detail: String?, error: String?) {
        val params = JSONObject().put("taskId", id)
        if (detail != null) params.put("detail", detail)
        if (error != null) params.put("error", error)
        runCatching { call("app.task.finish", params) }
    }

    override fun cancelled(id: Long): Boolean = runCatching {
        call("app.task.cancelled", JSONObject().put("taskId", id))
            .optBoolean("cancelled", false)
    }.getOrDefault(false)
}
