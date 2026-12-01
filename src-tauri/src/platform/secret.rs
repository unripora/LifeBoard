//! Windows DPAPI 凭据加解密（对齐 Kotlin `DpapiSecretCodec`）。
//!
//! 契约与核心 [`SecretCodec`] 一致：每次加密自包含、解密失败返回 `Err` 而不是 panic。
//! 非 Windows 平台没有 Crypt32，直接返回明确错误，由装配层决定是否降级。

use lifeboard_core::platform::SecretCodec;

/// 随密文保存的描述串，仅用于调试辨识，不放任何敏感内容。
const DESCRIPTION: &str = "LifeBoard plugin credential";
/// 不弹任何 UI：后台同步时弹窗会让进程永远等不到点击。
const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

/// DPAPI 实现。
pub struct DpapiCodec;

impl SecretCodec for DpapiCodec {
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        imp::protect(plain)
    }

    fn open(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
        imp::unprotect(sealed)
    }
}

#[cfg(windows)]
mod imp {
    use super::{CRYPTPROTECT_UI_FORBIDDEN, DESCRIPTION};
    use std::ffi::c_void;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            data_descr: *const u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            data_in: *const DataBlob,
            data_descr: *mut *mut u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(mem: *mut c_void) -> *mut c_void;
    }

    fn utf16(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// 把 DPAPI 写好的出参读成字节，并释放系统分配的内存。
    fn take_output(out: &mut DataBlob) -> Vec<u8> {
        if out.pb_data.is_null() || out.cb_data == 0 {
            return Vec::new();
        }
        // 先读字节再释放：LocalFree 之后 pb_data 就是野指针
        let bytes = unsafe { std::slice::from_raw_parts(out.pb_data, out.cb_data as usize) };
        let owned = bytes.to_vec();
        unsafe {
            LocalFree(out.pb_data as *mut c_void);
        }
        out.pb_data = std::ptr::null_mut();
        out.cb_data = 0;
        owned
    }

    pub(super) fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
        let input = DataBlob {
            cb_data: plain.len() as u32,
            pb_data: plain.as_ptr() as *mut u8,
        };
        let descr = utf16(DESCRIPTION);
        let mut out = DataBlob {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &input,
                descr.as_ptr(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err("DPAPI 加密失败".to_string());
        }
        Ok(take_output(&mut out))
    }

    pub(super) fn unprotect(sealed: &[u8]) -> Result<Vec<u8>, String> {
        if sealed.is_empty() {
            return Err("DPAPI 密文为空".to_string());
        }
        let input = DataBlob {
            cb_data: sealed.len() as u32,
            pb_data: sealed.as_ptr() as *mut u8,
        };
        let mut out = DataBlob {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err("DPAPI 解密失败（可能是换了 Windows 账户或密文被篡改）".to_string());
        }
        Ok(take_output(&mut out))
    }
}

#[cfg(not(windows))]
mod imp {
    pub(super) fn protect(_plain: &[u8]) -> Result<Vec<u8>, String> {
        Err("当前平台没有 DPAPI，无法加密插件凭据".to_string())
    }

    pub(super) fn unprotect(_sealed: &[u8]) -> Result<Vec<u8>, String> {
        Err("当前平台没有 DPAPI，无法解密插件凭据".to_string())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn dpapi_加解密可往返() {
        let codec = DpapiCodec;
        let sealed = codec.seal(b"hello-lifeboard").expect("加密失败");
        assert_ne!(sealed, b"hello-lifeboard");
        let plain = codec.open(&sealed).expect("解密失败");
        assert_eq!(plain, b"hello-lifeboard");
    }

    #[test]
    fn 非法密文返回错误而不是panic() {
        let codec = DpapiCodec;
        assert!(codec.open(b"not-a-dpapi-blob").is_err());
    }
}
