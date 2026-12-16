//! Android 宿主上下文交接。
//!
//! `rama` 的平台证书校验器在 Android 上通过 `ndk-context` 取 JavaVM 与 Application Context，
//! 再调用系统 `X509TrustManager`（遵循 `network_security_config` 与用户自装 CA）。
//! UniFFI/JNA 只负责加载动态库，不会自动初始化 `ndk-context`；必须由 Kotlin 在每个进程启动、
//! 首次 Rust HTTPS 请求之前调用 [`Java_com_lifeboard_app_rust_RustAndroidContext_nativeInit`]。
//! 缺这一步时平台校验器返回 `Android context is not initialized`，Rust 侧所有 HTTPS（DoH/ECH、
//! 上游连接）都会因证书校验不可用而失败。

use std::panic::AssertUnwindSafe;

/// Kotlin `RustAndroidContext.ensure(context)` 交入的 Context 是局部引用，升级为进程生命周期的全局引用。
///
/// # Safety
/// 参数必须来自 JVM 对 `RustAndroidContext.nativeInit(Context)` 的调用。
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_com_lifeboard_app_rust_RustAndroidContext_nativeInit(
    env: *mut jni_sys::JNIEnv,
    _class: jni_sys::jclass,
    context: jni_sys::jobject,
) {
    static INIT: std::sync::Once = std::sync::Once::new();
    let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
        if env.is_null() || context.is_null() {
            return;
        }
        INIT.call_once_force(|_| unsafe {
            let functions = &(**env).v1_1;
            let mut vm = std::ptr::null_mut();
            if (functions.GetJavaVM)(env, &mut vm) != jni_sys::JNI_OK || vm.is_null() {
                return;
            }
            let global = (functions.NewGlobalRef)(env, context);
            if global.is_null() {
                return;
            }
            // 全局引用由核心终身持有，避免 Activity 重建或局部引用失效。
            ndk_context::initialize_android_context(vm.cast(), global.cast());
        });
    }));
}
