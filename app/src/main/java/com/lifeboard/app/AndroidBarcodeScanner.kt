package com.lifeboard.app

import com.lifeboard.shared.platform.BarcodeScanException
import com.lifeboard.shared.platform.BarcodeScanner
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * [BarcodeScanner] 的 Android 实现（QCBookLog M1）。
 *
 * 与 `AndroidFilePicker` 同一套路：ActivityResultLauncher 必须在 Activity
 * 创建时注册，所以这里接收界面层给的启动函数，自己只负责把回调桥成挂起点。
 * 不在本类里做权限判断——权限由 [BarcodeScanActivity] 处理并带回错误码，
 * 两处各判一次容易出现「这边说没权限、那边说用户取消」的分叉。
 */
class AndroidBarcodeScanner(
    private val launcher: (
        continuous: Boolean,
        onResult: (String?) -> Unit,
        onError: (Throwable) -> Unit,
    ) -> Unit,
    /**
     * 调用方协程被取消时清掉界面上挂的回调。
     *
     * 不传也能工作（回调里会检查 `isActive`），但那样界面里会留着一段再也用不到的
     * 回调引用，且下一次扫码进入时要等旧结果回来才复位「扫码中」状态。
     */
    private val cancel: () -> Unit = {},
) : BarcodeScanner {

    override suspend fun scan(continuous: Boolean): String? =
        suspendCancellableCoroutine { cont ->
            cont.invokeOnCancellation { cancel() }
            launcher(
                continuous,
                { code -> if (cont.isActive) cont.resume(code) },
                { error -> if (cont.isActive) cont.resumeWithException(error) },
            )
        }

    companion object {
        /** 把 Activity 返回的错误码翻译成契约异常；未知码按相机不可用处理 */
        fun errorOf(code: String?): Throwable = when (code) {
            BarcodeScanException.PERMISSION_DENIED ->
                BarcodeScanException(BarcodeScanException.PERMISSION_DENIED, "相机权限被拒绝")

            else -> BarcodeScanException(
                BarcodeScanException.CAMERA_UNAVAILABLE,
                "相机不可用，请检查是否被其他应用占用",
            )
        }
    }
}
