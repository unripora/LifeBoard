// Windows 发行版不弹控制台窗口；调试版保留以便看日志。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod core_host;
#[cfg(all(windows, feature = "immersive-m0"))]
mod immersive_m0;
#[cfg(all(windows, feature = "immersive-m0"))]
mod surface_chrome_script;
mod media;
mod network_diag;
mod platform;
mod plugins;
mod proxy_host;
mod surface_ca;
mod surface_network;
#[cfg(windows)]
mod surface_snapshot;
mod surface_ech_proxy;
mod surface_window;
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
///
/// 每条都带本地时间戳与级别，方便把「哪一次启动」和「重启后是否复现」分开看。
pub(crate) fn log_at(level: &str, message: &str) {
    let Ok(home) = std::env::var("USERPROFILE") else {
        return;
    };
    let path = std::path::PathBuf::from(home).join(".lifeboard").join("shell.log");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let stamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let _ = writeln!(file, "{stamp} {level:<5} {message}");
    }
}

/// 常规信息。
pub(crate) fn log_line(message: &str) {
    log_at("INFO", message);
}

/// 需要人看一眼的问题（启动失败、能力降级、环境不满足）。
pub(crate) fn log_error(message: &str) {
    log_at("ERROR", message);
}

/// 启动横幅：把「这一次启动是什么环境」一次性记全，省得事后猜。
fn log_boot() {
    let profile = if cfg!(debug_assertions) { "debug" } else { "release" };
    log_line(&format!(
        "==== shell start v{} [{profile}] pid={} ====",
        env!("CARGO_PKG_VERSION"),
        std::process::id()
    ));

    match std::env::current_exe() {
        Ok(exe) => log_line(&format!("env: exe={}", exe.display())),
        Err(error) => log_error(&format!("env: 取可执行路径失败：{error}")),
    }
    if let Ok(cwd) = std::env::current_dir() {
        log_line(&format!("env: cwd={}", cwd.display()));
    }
    log_line(&format!(
        "env: argv={:?}",
        std::env::args().skip(1).collect::<Vec<_>>()
    ));

    // 本机 Chromium 沙箱起不来，缺了这个参数窗口会白屏，且不会有任何报错声音。
    let args = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
    if args.contains("--no-sandbox") {
        log_line("env: WebView2 --no-sandbox 已注入");
    } else {
        log_error(&format!(
            "env: 缺少 --no-sandbox（WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS={args:?}），本机大概率白屏；请用 start-local.bat / 桌面快捷方式启动"
        ));
    }
}

fn main() {
    log_boot();
    std::panic::set_hook(Box::new(|info| {
        log_error(&format!("PANIC: {info}"));
    }));

    let builder = tauri::Builder::default();
    #[cfg(all(windows, feature = "immersive-m0"))]
    let builder = immersive_m0::register_sample(builder);
    let app = builder
        // 单实例：第二次启动只把已有窗口唤到前台
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            log_line("single-instance: 已有实例，唤起主窗口");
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
        // 插件网页按「真站点」加载：`http://lbplugin.localhost/<pluginId>/...`
        // 不再把整页内联成字符串塞 srcDoc，插件可以用相对路径、ES module、
        // 字体与动态 import——Vite/React 的构建产物因此能直接跑。
        .register_uri_scheme_protocol("lbplugin", |ctx, request| {
            crate::plugins::protocol::handle(&ctx, &request)
        })
        .manage(core_host::HostState::default())
        .invoke_handler(tauri::generate_handler![
            commands::bridge_call,
            commands::shell_frontend_ready,
            commands::shell_log,
            commands::shell_capabilities,
            commands::core_retry,
            commands::app_exit,
        ])
        .setup(|app| {
            log_line("setup: begin");
            // 托盘失败不能挡住应用启动：记日志并退回「关窗即退出」
            if let Err(error) = setup_tray(app.handle()) {
                log_error(&format!("setup: 托盘创建失败，关窗将直接退出：{error}"));
            }
            #[cfg(all(windows, feature = "immersive-m0"))]
            immersive_m0::create_main_window(app)?;
            #[cfg(not(all(windows, feature = "immersive-m0")))]
            create_main_window(app);
            // 系统媒体集成（Windows SMTC）：必须排在窗口创建之后才能拿到 HWND
            #[cfg(windows)]
            media::init(app.handle());
            let handle = app.handle().clone();
            // 同进程 Rust 核心：不启动任何子进程，直接本进程装配全部业务
            tauri::async_runtime::spawn(async move {
                let core_app = handle.clone();
                match tauri::async_runtime::spawn_blocking(move || core_host::open(&core_app)).await {
                    Ok(Ok(host)) => {
                        handle.state::<core_host::HostState>().replace(host);
                        log_line("core: rust 核心就绪（同进程）");
                        emit_core_ready(&handle);
                    }
                    Ok(Err(error)) => {
                        log_error(&format!("setup: Rust 核心装配失败：{error}"));
                        handle.state::<core_host::HostState>().fail(&error);
                        commands::emit_core_failed(&handle, &error);
                    }
                    Err(error) => {
                        let message = format!("Rust 核心装配任务失败：{error}");
                        log_error(&format!("setup: {message}"));
                        handle.state::<core_host::HostState>().fail(&message);
                        commands::emit_core_failed(&handle, &message);
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // 有托盘才隐藏到托盘；没有托盘必须真正退出，否则窗口藏了就再也叫不回来。
            // 只处理主窗口：沉浸窗口等附属窗口的关闭要真正销毁（用户关掉它就该消失），
            // 否则会被当成「最小化到托盘」藏起来，surface.open 复用到的是一扇永远不可见的窗口。
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() != "main" {
                    return;
                }
                log_line("window: CloseRequested");
                if TRAY_AVAILABLE.load(std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.hide();
                    // 隐藏到托盘后让 WebView2 主动降到低内存档（官方 MemoryUsageTargetLevel）
                    set_webview_memory_low(window.app_handle(), true);
                }
                return;
            }
            // 沉浸窗口是独立顶层窗口，不会自动跟随宿主：由主窗口的移动/缩放推过去。
            // 覆盖窗口位置移动、尺寸变化、跨屏 DPI 变化与最小化/还原（最小化时同步函数自行跳过）。
            if window.label() == "main"
                && matches!(
                    event,
                    WindowEvent::Resized(_)
                        | WindowEvent::Moved(_)
                        | WindowEvent::ScaleFactorChanged { .. }
                )
            {
                surface_window::sync_to_main(window.app_handle());
            }
        })
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(error) => {
            // 构建失败 = 起不来，必须留下原因再退出（否则只剩一个什么都没发生过的窗口）
            log_error(&format!("shell: 外壳构建失败，进程退出：{error}"));
            std::process::exit(1);
        }
    };

    // 心跳：用于区分「外部杀进程」与「应用自身退出」。
    // 只记 0/5/10… 秒与最后一拍：够判断存活，又不至于把日志刷满（曾 30 行 tick 淹没报错）。
    std::thread::spawn(|| {
        for tick in 0..30 {
            std::thread::sleep(std::time::Duration::from_secs(2));
            if tick % 5 == 0 || tick == 29 {
                log_line(&format!("alive tick={tick} ({}s)", tick * 2));
            }
        }
        log_line("alive: 心跳线程结束");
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
    let _ = app.emit_to(tauri::EventTarget::webview("main"), "lifeboard:bridge", payload);
}

#[cfg(all(windows, feature = "immersive-m0"))]
fn main_window(app: &AppHandle) -> Option<tauri::Window> {
    app.get_window("main")
}

#[cfg(not(all(windows, feature = "immersive-m0")))]
fn main_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("main")
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = main_window(app) {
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
    #[cfg(feature = "immersive-m0")]
    let view = app.get_webview("main");
    #[cfg(not(feature = "immersive-m0"))]
    let view = app.get_webview_window("main");
    if let Some(window) = view {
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

/// 关闭 WebView2 原生右键菜单（返回/刷新/另存为/打印/检查等）。
///
/// 这是浏览器外壳自带的能力，不属于应用功能；在主文档和插件 iframe 内一并生效。
/// 输入框需要粘贴时用快捷键。
#[cfg(all(windows, feature = "immersive-m0"))]
type MainView = tauri::Webview;
#[cfg(all(windows, not(feature = "immersive-m0")))]
type MainView = tauri::WebviewWindow;

#[cfg(windows)]
fn disable_default_context_menu(window: &MainView) {
    let _ = window.with_webview(|webview| {
        let controller = webview.controller();
        let core = unsafe { controller.CoreWebView2() };
        let core = match core {
            Ok(core) => core,
            Err(error) => {
                log_error(&format!("webview: 获取 CoreWebView2 失败：{error}"));
                return;
            }
        };
        let settings = match unsafe { core.Settings() } {
            Ok(settings) => settings,
            Err(error) => {
                log_error(&format!("webview: 读取 WebView2 设置失败：{error}"));
                return;
            }
        };
        if unsafe { settings.SetAreDefaultContextMenusEnabled(false) }.is_ok() {
            log_line("webview: 原生右键菜单已禁用");
        } else {
            log_error("webview: 关闭原生右键菜单失败");
        }
    });
}

#[cfg(not(windows))]
fn disable_default_context_menu(_window: &tauri::WebviewWindow) {}

fn main_data_dir() -> std::path::PathBuf {
    let data_dir = std::env::var_os("USERPROFILE")
        .map(|home| {
            std::path::PathBuf::from(home)
                .join(".lifeboard")
                .join("webview2")
        })
        .unwrap_or_else(|| std::env::temp_dir().join("lifeboard-webview2"));
    if let Err(error) = std::fs::create_dir_all(&data_dir) {
        log_error(&format!(
            "window: 创建 WebView2 数据目录失败：{error}（path={}）",
            data_dir.display()
        ));
    }
    data_dir
}

const MAIN_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,Translate,OptimizationHints,CalculateNativeWinOcclusion \
             --enable-features=msWebView2SimulateMemoryPressureWhenInactive \
             --disable-extensions --disable-component-update --disable-background-networking --disable-sync \
             --no-first-run --no-default-browser-check --disable-breakpad \
             --js-flags=--max-old-space-size=256";

#[cfg(not(all(windows, feature = "immersive-m0")))]
fn create_main_window(app: &tauri::App) {
    match tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
        .title("LifeBoard")
        // 标题栏由前端自绘：去掉系统装饰，窗口按钮与拖拽区都在 Web 顶栏里
        .decorations(false)
        .inner_size(1280.0, 800.0)
        .min_inner_size(960.0, 640.0)
        .data_directory(main_data_dir())
        // 关掉本应用用不到的 Chromium 常驻组件，并限制渲染进程 JS 堆。
        // 注意：显式传参后必须自己带上 wry 默认的三个 disable-features。
        .additional_browser_args(MAIN_BROWSER_ARGS)
        .build()
    {
        Ok(window) => {
            log_line("window: 主窗口已创建");
            disable_default_context_menu(&window);
        }
        Err(error) => log_error(&format!("window: 主窗口创建失败：{error}")),
    }
}
