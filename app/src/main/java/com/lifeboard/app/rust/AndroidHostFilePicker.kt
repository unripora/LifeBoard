package com.lifeboard.app.rust

import com.lifeboard.shared.platform.FilePicker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import uniffi.lifeboard_core.HostFilePicker

/**
 * 系统文件选择的晚绑定适配（Phase 6.2b 补齐）。
 *
 * ## 为什么晚绑定
 *
 * Rust 核心可能由 `Application` 拉起（Worker 拉起的无界面进程），此时没有
 * `ActivityResultLauncher`；而选文件必须由可见的 Activity 发起。核心的句柄
 * 只在 `open` 时接收一次回调对象，所以这里用一个恒定的代理：
 * Activity 在 `onResume` 时 `bind(真实 picker)`，`onPause` 时解绑，避免
 * 单例长期持有已销毁的 Activity。
 *
 * ## 线程
 *
 * 核心在 IO 线程同步回调 [pickFile]；这里切到主线程发起选择，再用
 * `runBlocking` 等结果。必须保证**桥调用不在主线程**，否则会自锁。
 * 用户长时间不选、或 Activity 中途销毁时，超时返回 `null`，不把 IO 线程
 * 永久挂住。
 */
class AndroidHostFilePicker : HostFilePicker {

    @Volatile
    private var delegate: FilePicker? = null

    /** 由界面临时绑定；传 `null` 表示当前没有可用的选择入口。 */
    fun bind(picker: FilePicker?) {
        delegate = picker
    }

    override fun pickFile(): String? {
        val picker = delegate ?: return null
        return runCatching {
            runBlocking {
                withTimeoutOrNull(PICK_TIMEOUT_MS) {
                    withContext(Dispatchers.Main) {
                        picker.pickFile(listOf("*/*"))
                    }
                }
            }
        }.getOrNull()?.let { picked ->
            // 只用一个字符串过 FFI：带上展示名与大小，安装侧据此展示“装的是哪个包”
            buildJsonObject {
                put("uri", picked.uri)
                put("displayName", picked.displayName)
                put("sizeBytes", picked.sizeBytes)
            }.toString()
        }
    }

    private companion object {
        /** 选择器打开后最长等待：超时按取消处理，避免桥线程常驻。 */
        const val PICK_TIMEOUT_MS = 120_000L
    }
}
