package com.lifeboard.app.rust

import com.lifeboard.shared.platform.CaptureBackend
import com.lifeboard.shared.platform.CollectionBackend
import com.lifeboard.shared.platform.RefreshInterval
import com.lifeboard.shared.platform.SettingsStore
import kotlinx.coroutines.runBlocking
import uniffi.lifeboard_core.HostCapture
import uniffi.lifeboard_core.HostCollection
import uniffi.lifeboard_core.HostSettings

/**
 * Android 平台能力 → Rust 核心的回调适配（Phase 6.2b）。
 *
 * ## 线程约束
 *
 * UniFFI 回调是同步的：核心在桥调用线程上直接回调这些方法。带 `suspend`
 * 的平台写入在这里用 `runBlocking` 等完成，因此**桥调用必须在 IO 线程发起**
 * （`withContext(Dispatchers.IO)`），绝不能在主线程调 `CoreHandle.bridgeCall`，
 * 否则等待 WorkManager/系统服务时会把界面卡住。
 *
 * ## 未接线的能力
 *
 * 文件选择必须走 Activity result（异步 + 主线程），与同步回调不兼容；
 * 在实现「主线程弹窗 + 阻塞桥线程」之前，构造核心时不传 `HostFilePicker`，
 * 安装插件保持核心的降级提示。
 */

/** 键值设置，直接复用 Android 的 `SharedPreferences` 实现。 */
class AndroidHostSettings(
    private val store: SettingsStore,
) : HostSettings {

    override fun contains(key: String): Boolean = store.contains(key)

    override fun get(key: String): String = store.getString(key)

    override fun put(key: String, value: String) {
        store.putString(key, value)
    }
}

/** 自动刷新周期；枚举名与核心 `RefreshInterval` 完全一致（`OFF` / `MIN_30` / ...）。 */
class AndroidHostCollection(
    private val backend: CollectionBackend,
) : HostCollection {

    override fun supportsAutoRefresh(): Boolean = backend.supportsAutoRefresh

    override fun currentInterval(): String = backend.currentInterval().name

    override fun setInterval(interval: String) {
        // 未知名字不静默回退默认值，与核心 `RefreshInterval::from_name` 一致
        val target = RefreshInterval.entries.firstOrNull { it.name == interval } ?: return
        runBlocking { backend.setInterval(target) }
    }
}

/** 灭屏暂停读屏。 */
class AndroidHostCapture(
    private val backend: CaptureBackend,
) : HostCapture {

    override fun available(): Boolean = backend.available

    override fun pauseOnScreenOff(): Boolean = backend.isPauseOnScreenOff()

    override fun setPauseOnScreenOff(value: Boolean) {
        runBlocking { backend.setPauseOnScreenOff(value) }
    }
}
