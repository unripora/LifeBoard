package com.lifeboard.app.rust

import android.content.Context
import android.util.Log

/**
 * 把 Android 的 JavaVM 与 Application Context 交接给 Rust 核心（`ndk-context`）。
 *
 * Rust 侧的 TLS 证书校验（`rama` 平台校验器）在 Android 上经 JNI 调用系统 TrustManager，
 * 依赖 `ndk-context` 里的上下文；UniFFI/JNA 加载 `.so` 不会自动初始化它。缺这一步时，
 * Rust 发出的所有 HTTPS（DoH/ECH、上游连接）都会因证书校验不可用而失败。
 *
 * 必须在每个进程（主进程与 `:surface` 进程）首次调用 Rust 网络能力之前执行一次。
 */
object RustAndroidContext {
    private const val TAG = "RustAndroidContext"

    @Volatile
    private var ready = false

    @JvmStatic
    private external fun nativeInit(context: Context)

    fun ensure(context: Context) {
        if (ready) return
        synchronized(this) {
            if (ready) return
            try {
                // UniFFI 经 JNA 加载 liblifeboard_core.so；这里显式 loadLibrary 只是为了解析
                // nativeInit 符号，同一动态库重复加载由系统复用同一个句柄。
                System.loadLibrary("lifeboard_core")
                nativeInit(context.applicationContext)
                ready = true
            } catch (error: Throwable) {
                Log.e(TAG, "Rust Android 上下文交接失败", error)
            }
        }
    }
}
