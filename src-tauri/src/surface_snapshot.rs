//! 桌面沉浸页最小化前的真实缩略图抓取。
//!
//! 通过 WebView2 `CapturePreview` 抓一张 JPEG，转成 data URL 随
//! `surface.container.minimized` 事件送回主壳，驱动「整页吸进浮标」动画。
//! 调用方应在后台线程调用（内部等待 WebView2 UI 线程回调），避免阻塞主线程。

#![cfg(windows)]

use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::sync::mpsc;
use std::time::Duration;
use webview2_com::{
    CapturePreviewCompletedHandler, Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
    },
};
use windows::Win32::Foundation::HGLOBAL;
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
use windows::Win32::System::Com::{IStream, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};

/// 在 WebView2 上抓取当前画面并编码为 data URL。
///
/// `schedule` 负责把 `body` 投递到目标 WebView 的 UI 线程执行；本函数在调用线程
/// 阻塞等待回调，最多 `budget`。任何失败都返回 None，前端回退到渐变替身卡。
pub fn capture_preview<F>(schedule: F, budget: Duration) -> Option<String>
where
    F: FnOnce(Box<dyn FnOnce(&ICoreWebView2) + Send>) -> tauri::Result<()>,
{
    let (tx, rx) = mpsc::channel::<String>();
    let body: Box<dyn FnOnce(&ICoreWebView2) + Send> = Box::new(move |core| {
        let Ok(stream) = (unsafe { CreateStreamOnHGlobal(HGLOBAL(std::ptr::null_mut()), true) })
        else {
            return;
        };
        let stream_read = stream.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |error| {
            if error.is_ok() {
                if let Ok(bytes) = unsafe { read_stream(&stream_read) } {
                    if !bytes.is_empty() {
                        let _ = tx.send(format!(
                            "data:image/jpeg;base64,{}",
                            STANDARD.encode(bytes)
                        ));
                    }
                }
            }
            Ok(())
        }));
        unsafe {
            let _ = core.CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
                &stream,
                &handler,
            );
        }
    });
    if schedule(body).is_err() {
        return None;
    }
    rx.recv_timeout(budget).ok()
}

unsafe fn read_stream(stream: &IStream) -> Result<Vec<u8>, windows::core::Error> {
    unsafe {
        stream.Seek(0, STREAM_SEEK_SET, None)?;
        let mut stat = STATSTG::default();
        stream.Stat(&mut stat, STATFLAG_NONAME)?;
        let len = stat.cbSize as usize;
        if len == 0 {
            return Ok(Vec::new());
        }
        let mut bytes = vec![0u8; len];
        let mut read = 0u32;
        stream
            .Read(bytes.as_mut_ptr() as *mut core::ffi::c_void, len as u32, Some(&mut read))
            .ok()?;
        bytes.truncate(read as usize);
        Ok(bytes)
    }
}
