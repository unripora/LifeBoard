//! Windows 系统媒体集成（SMTC）。
//!
//! 只做**遥控方向**：把任务栏媒体卡片与媒体键（播放/暂停/停止）转成
//! `media.command` 事件发给 Web，由 Web 播放器执行。播放真源仍在页面里的
//! `HTMLAudioElement`，桌面壳不接管解码。
//!
//! 这是有意的降级：SMTC 需要完整的状态回传（标题/进度/播放状态）才能刷新
//! 卡片图标，而那条链路要新增跨端契约；当前只保证「按键能用」。
#![cfg(windows)]

use std::sync::OnceLock;

use serde_json::json;
use tauri::{AppHandle, Emitter};
use windows::core::{factory, Result as WinResult};
use windows::Foundation::TypedEventHandler;
use windows::Media::{
    MediaPlaybackStatus, SystemMediaTransportControls,
    SystemMediaTransportControlsButton, SystemMediaTransportControlsButtonPressedEventArgs,
};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::WinRT::{
    ISystemMediaTransportControlsInterop, RoInitialize, RO_INIT_SINGLETHREADED,
};

const BRIDGE_EVENT: &str = "lifeboard:bridge";

static APP: OnceLock<AppHandle> = OnceLock::new();

/// 在窗口创建之后调用：SMTC 必须绑定到一个真实 HWND。
pub fn init(app: &AppHandle) {
    let Some(window) = crate::main_window(app) else {
        return;
    };
    let Ok(hwnd) = window.hwnd() else {
        crate::log_line("media: 取窗口句柄失败，系统媒体集成不可用");
        return;
    };
    let _ = APP.set(app.clone());
    // 主线程可能已由 WebView2 初始化过 COM；重复初始化返回 RPC_E_CHANGED_MODE，
    // 只影响模式，不影响后续激活工厂，忽略即可。
    unsafe {
        let _ = RoInitialize(RO_INIT_SINGLETHREADED);
    }
    match unsafe { attach(hwnd) } {
        Ok(_) => crate::log_line("media: SMTC 已启用"),
        Err(error) => crate::log_line(&format!("media: SMTC 初始化失败 {error}")),
    }
}

unsafe fn attach(hwnd: HWND) -> WinResult<()> {
    let interop: ISystemMediaTransportControlsInterop =
        factory::<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>()?;
    let controls: SystemMediaTransportControls = interop.GetForWindow(hwnd)?;
    controls.SetIsEnabled(true)?;
    controls.SetIsPlayEnabled(true)?;
    controls.SetIsPauseEnabled(true)?;
    controls.SetIsStopEnabled(true)?;
    controls.SetPlaybackStatus(MediaPlaybackStatus::Stopped)?;

    let for_events = controls.clone();
    let handler = TypedEventHandler::<
        SystemMediaTransportControls,
        SystemMediaTransportControlsButtonPressedEventArgs,
    >::new(
        move |_sender: windows::core::Ref<'_, SystemMediaTransportControls>,
              args: windows::core::Ref<'_, SystemMediaTransportControlsButtonPressedEventArgs>| {
            let command = match args.ok()?.Button()? {
                SystemMediaTransportControlsButton::Play => "play",
                SystemMediaTransportControlsButton::Pause => "pause",
                SystemMediaTransportControlsButton::Stop => "stop",
                _ => return Ok(()),
            };
            // 卡片状态先乐观跟上按键，避免按了暂停图标还停在播放
            let status = match command {
                "play" => MediaPlaybackStatus::Playing,
                "pause" => MediaPlaybackStatus::Paused,
                _ => MediaPlaybackStatus::Stopped,
            };
            let _ = for_events.SetPlaybackStatus(status);
            emit(command);
            Ok(())
        },
    );
    controls.ButtonPressed(&handler)?;
    Ok(())
}

fn emit(command: &str) {
    let Some(app) = APP.get() else {
        return;
    };
    let _ = app.emit_to(
        tauri::EventTarget::webview("main"),
        BRIDGE_EVENT,
        json!({
            "event": "media.command",
            "payload": { "command": command },
        }),
    );
}
