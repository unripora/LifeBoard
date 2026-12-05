// Windows 发行版不弹控制台窗口；调试版保留以便看日志。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod core_host;
mod platform;
mod plugins;
mod proxy_host;
mod sync;

use std::io::Write;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};

/// 托盘是否创建成功。失败时关窗必须真正退出，否则窗口一藏就叫不回来。
static TRAY_AVAILABLE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 供 `shell_capabilities` 如实上报托盘能力（D10）
pub(crate) fn tray_available() -> bool {
    TRAY_AVAILABLE.load(std::sync::atomic::Ordering::SeqCst)
}

/// 壳日志：写 `~/.lifeboard/shell.log`。
///
/// 发行版是 GUI 子系统，没有控制台；靠 stderr 看不到任何东西。
/// 排查启动/退出问题时需要一个真实落盘的通道。
pub(crate) fn log_line(message: &str) {
    let Ok(home) = std::env::var("USERPROFILE") else {
        return;
    };
    let path = std::path::PathBuf::from(home).join(".lifeboard").join("shell.log");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{message}");
    }
}

fn main() {
    log_line("==== shell start ====");
    std::panic::set_hook(Box::new(|info| {
        log_line(&format!("PANIC: {info}"));
    }));

    let app = tauri::Builder::default()
        // 单实例：第二次启动只把已有窗口唤到前台
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main(app);
        }))
        // 位置/尺寸照常记忆，但不要把 decorations 一起恢复：
        // 旧的系统标题栏状态会把自绘顶栏重新盖住。
        // 可见性也不恢复：上次「隐藏到托盘」后退出，若记住 visible=false，
        // 下次启动窗口会直接不出现（进程在、界面没影），只能靠托盘菜单找回。
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        - tauri_plugin_window_state::StateFlags::DECORATIONS
                        - tauri_plugin_window_state::StateFlags::VISIBLE,
                )
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .manage(core_host::HostState::default())
        .invoke_handler(tauri::generate_handler![
            commands::bridge_call,
            commands::shell_frontend_ready,
            commands::shell_capabilities,
            commands::core_retry,
            commands::app_exit,
        ])
        .setup(|app| {
            log_line("setup: begin");
            // 托盘失败不能挡住应用启动：记日志并退回「关窗即退出」
            if let Err(error) = setup_tray(app.handle()) {
                log_line(&format!("setup: 托盘创建失败，关窗将直接退出：{error}"));
            }
            create_main_window(app);
            let handle = app.handle().clone();
            // 同进程 Rust 核心：不启动任何子进程，直接本进程装配全部业务
            tauri::async_runtime::spawn(async move {
                match tauri::async_runtime::spawn_blocking(core_host::open).await {
                    Ok(Ok(host)) => {
                        handle.state::<core_host::HostState>().replace(host);
                        log_line("core: rust 核心就绪（同进程）");
                        emit_core_ready(&handle);
                    }
                    Ok(Err(error)) => {
                        log_line(&format!("setup: Rust 核心装配失败：{error}"));
                        handle.state::<core_host::HostState>().fail(&error);
                        commands::emit_core_failed(&handle, &error);
                    }
                    Err(error) => {
                        let message = format!("Rust 核心装配任务失败：{error}");
                        log_line(&format!("setup: {message}"));
                        handle.state::<core_host::HostState>().fail(&message);
                        commands::emit_core_failed(&handle, &message);
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // 有托盘才隐藏到托盘；没有托盘必须真正退出，否则窗口藏了就再也叫不回来。
            if let WindowEvent::CloseRequested { api, .. } = event {
                log_line("window: CloseRequested");
                if TRAY_AVAILABLE.load(std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.hide();
                    // 隐藏到托盘后让 WebView2 主动降到低内存档（官方 MemoryUsageTargetLevel）
                    set_webview_memory_low(window.app_handle(), true);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("LifeBoard 外壳构建失败");

    // 心跳：用于区分「外部杀进程」与「应用自身退出」
    std::thread::spawn(|| {
        for tick in 0..30 {
            std::thread::sleep(std::time::Duration::from_secs(2));
            log_line(&format!("alive tick={tick}"));
        }
    });

    app.run(|_app, event| match event {
        RunEvent::Exit => log_line("RunEvent::Exit"),
        RunEvent::ExitRequested { .. } => log_line("RunEvent::ExitRequested"),
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Destroyed,
            ..
        } => log_line(&format!("RunEvent::WindowEvent Destroyed label={label}")),
        _ => {}
    });
}

/// 托盘：显示主窗口 / 退出。
fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示 LifeBoard", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "quit" => commands::request_exit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::DoubleClick { .. } = event {
                show_main(tray.app_handle());
            }
        });
    // Windows 上创建托盘必须有图标；优先用打包进二进制的默认窗口图标
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    TRAY_AVAILABLE.store(true, std::sync::atomic::Ordering::SeqCst);
    log_line("setup: tray ok");
    Ok(())
}

/// 同进程核心就绪通知：与 Kotlin 路径的 `core.ready` 语义对齐。
pub(crate) fn emit_core_ready(app: &AppHandle) {
    let payload = serde_json::json!({
        "event": "core.ready",
        "payload": { "coreVersion": lifeboard_core::CORE_VERSION },
    });
    let _ = app.emit_to("main", "lifeboard:bridge", payload);
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        set_webview_memory_low(app, false);
    }
}

/// 通过 WebView2 官方 API 调整内存档位：
/// 窗口隐藏到托盘时降到 LOW（引擎丢弃缓存/换出内存），重新显示时恢复 NORMAL。
#[cfg(windows)]
fn set_webview_memory_low(app: &AppHandle, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.with_webview(move |webview| {
            let controller = webview.controller();
            let core = unsafe { controller.CoreWebView2() };
            if let Ok(core) = core {
                if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                    let level = if low {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                    } else {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                    };
                    let _ = unsafe { core19.SetMemoryUsageTargetLevel(level) };
                    log_line(&format!(
                        "webview: memory target {}",
                        if low { "LOW" } else { "NORMAL" }
                    ));
                }
            }
        });
    }
}

#[cfg(not(windows))]
fn set_webview_memory_low(_app: &AppHandle, _low: bool) {}

fn create_main_window(app: &tauri::App) {
    let data_dir = std::env::var_os("USERPROFILE")
        .map(|home| {
            std::path::PathBuf::from(home)
                .join(".lifeboard")
                .join("webview2")
        })
        .unwrap_or_else(|| std::env::temp_dir().join("lifeboard-webview2"));
    if let Err(error) = std::fs::create_dir_all(&data_dir) {
        log_line(&format!(
            "window: 创建 WebView2 数据目录失败：{error}（path={}）",
            data_dir.display()
        ));
    }
    match tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
        .title("LifeBoard")
        // 标题栏由前端自绘：去掉系统装饰，窗口按钮与拖拽区都在 Web 顶栏里
        .decorations(false)
        .inner_size(1280.0, 800.0)
        .min_inner_size(960.0, 640.0)
        .data_directory(data_dir)
        // 关掉本应用用不到的 Chromium 常驻组件，并限制渲染进程 JS 堆。
        // 注意：显式传参后必须自己带上 wry 默认的三个 disable-features。
        .additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,Translate,OptimizationHints,CalculateNativeWinOcclusion \
             --enable-features=msWebView2SimulateMemoryPressureWhenInactive \
             --disable-extensions --disable-component-update --disable-background-networking --disable-sync \
             --no-first-run --no-default-browser-check --disable-breakpad \
             --js-flags=--max-old-space-size=256",
        )
        .build()
    {
        Ok(_) => log_line("window: 主窗口已创建"),
        Err(error) => log_line(&format!("window: 主窗口创建失败：{error}")),
    }
}
