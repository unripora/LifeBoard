package com.lifeboard.app.web

import android.app.Activity
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.PixelCopy
import android.view.View
import java.io.ByteArrayOutputStream

/**
 * 沉浸页最小化前的画面快照。
 *
 * 用 PixelCopy 抓当前窗口画面，降采样到 ≤960px 后压成 JPEG data URL；
 * 抓不到（窗口未就绪 / FLAG_SECURE 等）时回调 null，主壳回退到替身卡。
 */
object SurfaceSnapshot {

    fun capture(activity: Activity, anchor: View, onDone: (String?) -> Unit) {
        val window = activity.window
        val decor = window?.decorView
        if (window == null || decor == null || decor.width <= 0 || decor.height <= 0 ||
            !anchor.isAttachedToWindow
        ) {
            onDone(null)
            return
        }
        val bitmap = runCatching {
            Bitmap.createBitmap(decor.width, decor.height, Bitmap.Config.ARGB_8888)
        }.getOrNull()
        if (bitmap == null) {
            onDone(null)
            return
        }
        val main = Handler(Looper.getMainLooper())
        var delivered = false
        fun deliver(data: String?) {
            if (delivered) return
            delivered = true
            onDone(data)
        }
        // PixelCopy 回调迟迟不来也要让最小化继续
        main.postDelayed({ deliver(null) }, 220L)
        val queued = runCatching {
            PixelCopy.request(window, bitmap, { result: Int ->
                val data = if (result == PixelCopy.SUCCESS) encode(bitmap) else null
                if (!bitmap.isRecycled) bitmap.recycle()
                deliver(data)
            }, main)
        }.isSuccess
        if (!queued) {
            if (!bitmap.isRecycled) bitmap.recycle()
            deliver(null)
        }
    }

    /** 降采样 + JPEG 压缩成 data URL：控制载荷体积 */
    private fun encode(source: Bitmap): String? = runCatching {
        val maxSide = 960f
        val scale = minOf(1f, maxSide / maxOf(source.width, source.height))
        val scaled = if (scale < 1f) {
            Bitmap.createScaledBitmap(
                source,
                maxOf(1, (source.width * scale).toInt()),
                maxOf(1, (source.height * scale).toInt()),
                true,
            )
        } else {
            source
        }
        val buffer = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 72, buffer)
        if (scaled !== source) scaled.recycle()
        val encoded = Base64.encodeToString(buffer.toByteArray(), Base64.NO_WRAP)
        "data:image/jpeg;base64,$encoded"
    }.getOrNull()
}
