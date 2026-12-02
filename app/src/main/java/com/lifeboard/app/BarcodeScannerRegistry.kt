package com.lifeboard.app

import com.lifeboard.shared.platform.BarcodeScanException
import com.lifeboard.shared.platform.BarcodeScanner

/**
 * 扫码能力的进程级注册表（QCBookLog M1/M4）。
 *
 * ## 为什么需要它
 *
 * 插件运行时（`JsPluginLoader`）是进程级单例，插件调用 `ctx.barcode.scan`
 * 时不一定持有任何 Activity；而扫码必须由 Activity 的
 * `ActivityResultLauncher` 承载（注册时机受生命周期约束）。
 *
 * 两侧都不该互相持有，于是中间放一个只存「当前可用实现」的注册表：
 * - [WebShellActivity] 在 `onCreate` 绑定、`onDestroy` 解绑
 * - 插件桥接通过 [scan] 取用；未绑定时如实报错，而不是卡住或返回 null
 *
 * 与 FilePicker 的「进程级单例 + Activity 后绑定」是同一套思路。
 */
object BarcodeScannerRegistry {

    @Volatile
    private var scanner: BarcodeScanner? = null

    /** 界面就绪时绑定；传 null 表示解绑 */
    fun bind(value: BarcodeScanner?) {
        scanner = value
    }

    /**
     * 调起扫码。
     *
     * @throws BarcodeScanException 当前没有可用界面（例如后台任务里调用）
     */
    suspend fun scan(continuous: Boolean): String? {
        val current = scanner ?: throw BarcodeScanException(
            BarcodeScanException.CAMERA_UNAVAILABLE,
            "扫码界面未就绪，请先打开应用",
        )
        return current.scan(continuous)
    }
}
