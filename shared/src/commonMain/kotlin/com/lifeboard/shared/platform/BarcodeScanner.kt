package com.lifeboard.shared.platform

/**
 * 条码扫描能力（QCBookLog M1）。
 *
 * 扫码必须由平台层实现：相机预览与权限申请都依赖 Activity（Android）、
 * 桌面端没有等价入口。契约只描述「打开扫码界面、拿回一个字符串」，
 * 具体用 CameraX / ZXing 还是系统扫码组件由各端决定。
 *
 * 取消与失败严格分开：取消返回 `null`（用户主动放弃，不算错误），
 * 权限被拒或相机不可用抛 [BarcodeScanException]，前端才能给出「去授权」
 * 而不是「扫码失败，请重试」这种误导提示。
 */
interface BarcodeScanner {

    /**
     * 打开扫码界面。
     *
     * @param continuous true 时命中后不立即关闭，允许连续扫多个码，
     *   完成时返回最后一个；false 时命中即返回。
     * @return 条码内容；用户取消返回 null
     * @throws BarcodeScanException 权限被拒、相机不可用或底层初始化失败
     */
    suspend fun scan(continuous: Boolean = false): String?
}

/** 扫码失败。[code] 供前端区分权限问题与其它错误 */
class BarcodeScanException(val code: String, message: String) : Exception(message) {

    companion object {
        /** 相机权限被拒绝 */
        const val PERMISSION_DENIED = "PERMISSION_DENIED"

        /** 相机不可用（被占用、初始化失败等） */
        const val CAMERA_UNAVAILABLE = "CAMERA_UNAVAILABLE"

        /**
         * 已有一次扫码在进行。
         *
         * 扫码依赖界面的 `ActivityResultLauncher`，同时只能挂一组结果回调；
         * 并发调用会让回调互相覆盖，因此后来的请求直接以此码失败。
         */
        const val BUSY = "BUSY"
    }
}
