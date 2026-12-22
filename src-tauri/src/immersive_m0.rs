//! 仅实验构建启用：`surface.container.*` 的同窗实现。
//!
//! 页面是主窗口里的子视图；控制条不再用独立窗口，而是通过 `initialization_script`
//! 注入页面 DOM（与浏览器扩展的 content script 同思路），天然浮在页面内容之上。
use std::{cell::RefCell, collections::HashMap, rc::Rc, sync::{LazyLock, Mutex, MutexGuard}, time::Duration};
use tauri::{webview::WebviewBuilder, window::WindowBuilder, AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Rect, WebviewUrl};
use windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
use windows::{Win32::{Foundation::*, UI::{Shell::*, WindowsAndMessaging::*}}};
use crate::surface_network::BrowserSetup;

/// 每会话独立子视图 label 前缀；label 与 surfaceId 单调递增、永不复用。
const SURFACE_LABEL_PREFIX: &str = "surface-view-";
/// 默认活跃会话上限。
const MAX_SESSIONS: usize = 3;
const ID: usize = 0x4c42;
/// 小窗顶部留给拖动/控制条的高度（物理/逻辑同值，无边框窗口内偏移）。
const MINI_BAR_H: u32 = 44;

/// 一个沉浸页会话：保留页面实例、浏览环境、折叠状态与归属标识。
#[derive(Clone)]
struct SessionInfo {
    surface_id: String,
    label: String,
    plugin: String,
    instance: String,
    session: String,
    minimized: bool,
    ready: bool,
    browser: Option<BrowserSetup>,
    last_used: u64,
}

#[derive(Default)]
struct Registry {
    next_id: u64,
    clock: u64,
    active: Option<String>,
    /// 当前被移到独立小窗的页面 label
    mini_label: Option<String>,
    /// surfaceId → 会话
    sessions: HashMap<String, SessionInfo>,
}

static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(|| Mutex::new(Registry::default()));
fn registry() -> MutexGuard<'static, Registry> {
    REGISTRY.lock().unwrap_or_else(|error| error.into_inner())
}

static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();
/// 小窗固定态：置顶、不可移动、移出淡出、移入恢复。
static PINNED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

use crate::surface_chrome_script::CHROME_SCRIPT;

pub fn register_sample(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
}

/// 构造指定 label 的沉浸页子视图；每个会话独立 label。
fn surface_builder(label: String, setup: Option<&BrowserSetup>) -> WebviewBuilder<tauri::Wry> {
    let blank = tauri::Url::parse("about:blank").expect("about:blank");
    let action_label = label.clone();
    let mut builder = WebviewBuilder::new(label, WebviewUrl::External(blank))
        .initialization_script(CHROME_SCRIPT)
        .on_navigation(move |url| {
            if url.host_str() == Some("lbchrome.localhost") {
                if let Some(query) = url.query() {
                    for pair in query.split('&') {
                        if let Some(action) = pair.strip_prefix("x=") {
                            if let Some(app) = APP.get() { run_action(app, &action_label, action); }
                        }
                    }
                }
                return false;
            }
            true
        })
        .on_page_load(|webview, event| {
            crate::log_line(&format!("M0 导航 {:?}", event.event()));
            // 兜底：页面加载完成后再注入一次（幂等，已有节点会直接返回）。
            if matches!(event.event(), tauri::webview::PageLoadEvent::Finished) {
                let _ = webview.eval(CHROME_SCRIPT);
            }
        });
    if let Some(setup) = setup {
        builder = builder.additional_browser_args(&setup.args);
        if let Some(dir) = &setup.data_dir {
            if let Err(error) = std::fs::create_dir_all(dir) {
                crate::log_error(&format!("M0 创建沉浸页数据目录失败：{error}"));
            }
            builder = builder.data_directory(dir.clone());
        }
    }
    builder
}

/// 重建指定 label 的子视图；同一数据目录换代理参数时立即重建会返回 0x8007139F，
/// 按固定短间隔重试直到旧进程退出。调用方在后台线程推进，不阻塞前端调用。
fn recreate_surface_label(
    app: &AppHandle,
    window: &tauri::Window,
    label: &str,
    setup: Option<&BrowserSetup>,
) -> Result<tauri::Webview, String> {
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    let mut attempts = 0u32;
    loop {
        attempts += 1;
        if let Some(stale) = app.get_webview(label) {
            let _ = stale.close();
        }
        let size = window.inner_size().map_err(|error| error.to_string())?;
        match window.add_child(surface_builder(label.to_string(), setup), PhysicalPosition::new(0, 0), size) {
            Ok(page) => {
                if attempts > 1 {
                    crate::log_line(&format!("M0 沉浸视图等待旧环境释放后重建，第 {attempts} 次成功"));
                }
                return Ok(page);
            }
            Err(error) => {
                let message = error.to_string();
                if !crate::surface_network::retryable_browser_start_error(&message) {
                    return Err(format!("重建沉浸视图失败：{message}"));
                }
                if std::time::Instant::now() >= deadline {
                    if let Some(stale) = app.get_webview(label) {
                        let _ = stale.close();
                    }
                    return Err(format!(
                        "重建沉浸视图失败：{message}（旧浏览器环境尚未释放，请稍后重新打开）"
                    ));
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    }
}

pub fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
    let window = WindowBuilder::new(app, "main").title("LifeBoard · M0")
        .decorations(false).inner_size(1280.,800.).min_inner_size(960.,640.).build()?;
    let main = window.add_child(WebviewBuilder::new("main", WebviewUrl::App("index.html".into()))
        .data_directory(crate::main_data_dir()).additional_browser_args(crate::MAIN_BROWSER_ARGS),
        PhysicalPosition::new(0,0), window.inner_size()?)?;
    crate::disable_default_context_menu(&main);
    let hwnd = window.hwnd()?;
    let _ = APP.set(app.handle().clone());
    let mut probe = Probe { main, scale: 0., bounds: RECT::default() };
    unsafe {
        probe.layout(hwnd);
        let state = Rc::new(RefCell::new(probe));
        if !SetWindowSubclass(hwnd,Some(dispatch),ID,Rc::as_ptr(&state) as usize).as_bool() {
            return Err(tauri::Error::Anyhow(windows::core::Error::from_thread().into()));
        }
        let _ = Rc::into_raw(state);
    }
    Ok(())
}

struct Probe {
    main: tauri::Webview,
    scale: f64,
    bounds: RECT,
}

/// 主窗口尺寸变化时把当前前台会话的子视图贴齐客户区
pub(crate) fn layout_active_surface() {
    let Some(app) = APP.get() else { return; };
    let Some(window) = app.get_window("main") else { return; };
    let Ok(size) = window.inner_size() else { return; };
    let label = {
        let reg = registry();
        reg.active.as_ref()
            .and_then(|id| reg.sessions.get(id))
            .filter(|session| session.ready && !session.minimized)
            .map(|session| session.label.clone())
    };
    if let Some(label) = label {
        if let Some(surface) = app.get_webview(&label) {
            let full = Rect { position: PhysicalPosition::new(0, 0).into(), size: size.into() };
            if let Err(error) = surface.set_bounds(full) {
                crate::log_error(&format!("M0 页面布局失败 {error}"));
            }
        }
    }
}

impl Probe {
    unsafe fn layout(&mut self, hwnd: HWND) {
        let mut area = RECT::default();
        if GetClientRect(hwnd,&mut area).is_err() || area.right < 1 || area.bottom < 1 { return; }
        self.scale = self.main.window().scale_factor().unwrap_or(1.);
        self.bounds = RECT{left:0,top:0,right:area.right,bottom:area.bottom};
        let full = Rect { position: PhysicalPosition::new(0,0).into(),
            size: PhysicalSize::new(area.right as u32,area.bottom as u32).into() };
        if let Err(e) = self.main.set_bounds(full) { crate::log_error(&format!("M0 主视图布局失败 {e}")); }
        layout_active_surface();
    }
}

unsafe extern "system" fn dispatch(hwnd: HWND,msg:u32,wp:WPARAM,lp:LPARAM,id:usize,data:usize) -> LRESULT {
    let raw = data as *const RefCell<Probe>;
    if msg==WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd,Some(dispatch),id);
        drop(Rc::from_raw(raw));
        return DefSubclassProc(hwnd,msg,wp,lp);
    }
    if !matches!(msg,WM_SIZE|WM_DPICHANGED) {return DefSubclassProc(hwnd,msg,wp,lp);}
    Rc::increment_strong_count(raw);
    let state = Rc::from_raw(raw);
    let Ok(mut probe) = state.try_borrow_mut() else { return DefSubclassProc(hwnd,msg,wp,lp); };
    probe.layout(hwnd);
    drop(probe);
    DefSubclassProc(hwnd,msg,wp,lp)
}


// ---------------- `surface.container.*` 的同窗实现（多会话） ----------------

fn run_action(app: &AppHandle, label: &str, action: &str) {
    let runner = app.clone();
    let label = label.to_string();
    let action = action.to_string();
    let _ = runner.clone().run_on_main_thread(move || {
        let surface_id = {
            let reg = registry();
            reg.sessions
                .values()
                .find(|session| session.label == label)
                .map(|session| session.surface_id.clone())
        };
        match action.as_str() {
            "refresh" => {
                if let Some(page) = runner.get_webview(&label) {
                    let _ = page.reload();
                }
            }
            "min" => {
                if let Some(id) = surface_id {
                    minimize(&runner, Some(&id));
                }
            }
            "close" => {
                if let Some(id) = surface_id {
                    close(&runner, Some(&id));
                }
            }
            "mini" => {
                if let Some(id) = surface_id {
                    open_mini(&runner, &id);
                }
            }
            "back" => {
                if let Some(id) = surface_id {
                    back_to_main(&runner, &id);
                }
            }
            "pin" => {
                let next = !PINNED.load(std::sync::atomic::Ordering::Relaxed);
                PINNED.store(next, std::sync::atomic::Ordering::Relaxed);
                crate::log_line(&format!("M0 固定={next}"));
            }
            "drag" => start_mini_drag(&runner),
            _ => {}
        }
    });
}

/// 小窗返回主窗口：同一视图移回主窗，关闭小窗。
fn back_to_main(app: &AppHandle, surface_id: &str) {
    let Some(info) = registry().sessions.get(surface_id).cloned() else { return; };
    let Some(main) = app.get_window("main") else { return; };
    if let Some(page) = app.get_webview(&info.label) {
        match page.reparent(&main) {
            Ok(()) => crate::log_line("M0 小窗返回主窗"),
            Err(error) => crate::log_error(&format!("M0 小窗返回失败 {error}")),
        }
        let _ = page.set_bounds(full_bounds(app));
        let _ = page.show();
    }
    {
        let mut reg = registry();
        if let Some(session) = reg.sessions.get_mut(surface_id) {
            session.minimized = false;
        }
        reg.active = Some(surface_id.to_string());
        reg.mini_label = None;
    }
    if let Some(mini) = app.get_window("m0-mini") {
        let _ = mini.close();
    }
}

fn full_bounds(app: &AppHandle) -> Rect {
    let size = app.get_window("main")
        .and_then(|window| window.inner_size().ok())
        .unwrap_or(PhysicalSize::new(1280, 672));
    Rect { position: PhysicalPosition::new(0, 0).into(), size: size.into() }
}

/// 发送容器事件（带 surfaceId / sessionId / instanceId 归属，供前端按会话分派）。
fn notify_event(app: &AppHandle, info: &SessionInfo, minimized: bool, snapshot: Option<String>) {
    let mut payload = serde_json::json!({
        "pluginId": info.plugin,
        "instanceId": info.instance,
        "surfaceId": info.surface_id,
        "sessionId": info.session,
        "minimized": minimized,
    });
    if minimized {
        if let Some(image) = snapshot.filter(|value| !value.is_empty()) {
            payload["snapshot"] = serde_json::Value::String(image);
        }
    }
    let message = serde_json::json!({
        "event": if minimized { "surface.container.minimized" } else { "surface.container.closed" },
        "payload": payload,
    });
    if let Err(error) = app.emit_to(tauri::EventTarget::webview("main"), crate::commands::BRIDGE_EVENT, message) {
        crate::log_error(&format!("M0 容器事件发送失败：{error}"));
    }
}

/// 异步创建/导航失败：通知前端结束 loading 并允许重试。
fn emit_open_failed(app: &AppHandle, info: &SessionInfo, message: &str) {
    let message = serde_json::json!({
        "event": "surface.container.openFailed",
        "payload": {
            "pluginId": info.plugin,
            "instanceId": info.instance,
            "surfaceId": info.surface_id,
            "sessionId": info.session,
            "code": "SURFACE_OPEN_FAILED",
            "message": message,
            "retryable": true,
        },
    });
    if let Err(error) = app.emit_to(tauri::EventTarget::webview("main"), crate::commands::BRIDGE_EVENT, message) {
        crate::log_error(&format!("M0 打开失败事件发送失败：{error}"));
    }
}

/// 抓取指定会话当前画面（需在后台线程调用，内部等待 WebView2 回调）。
fn capture_snapshot_for(app: &AppHandle, label: &str) -> Option<String> {
    let page = app.get_webview(label)?;
    crate::surface_snapshot::capture_preview(
        |body| {
            page.with_webview(move |webview| {
                let core = unsafe { webview.controller().CoreWebView2() };
                if let Ok(core) = core {
                    body(&core);
                }
            })
        },
        Duration::from_millis(400),
    )
}

fn sanitize_url(raw: &str) -> Result<tauri::Url, String> {
    let url: tauri::Url = raw.trim().parse().map_err(|_| "沉浸页地址不合法".to_string())?;
    match url.scheme() {
        "http" | "https" => {}
        _ => return Err("沉浸页只支持 http/https".into()),
    }
    Ok(url)
}

/// 皮肤必须在首次导航前注册：WebView2 只对之后创建的文档执行注入脚本。
fn prepare_skin(app: &AppHandle, label: &str, resolution_id: Option<&str>, plugin_id: &str) {
    let Some(id) = resolution_id.map(str::trim).filter(|value| !value.is_empty()) else {
        return;
    };
    let registry_opt = app
        .state::<crate::core_host::HostState>()
        .wait_ready(Duration::from_millis(500))
        .ok()
        .and_then(|core| core.plugin_registry());
    let value = crate::plugins::skin::prepare_for_window(app, label, registry_opt.as_deref(), id);
    let state = value
        .get("result")
        .and_then(|result| result.get("state"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown");
    crate::log_line(&format!("M0 皮肤注入 plugin={plugin_id} state={state}"));
}

/// 关闭当前小窗并把页面归还主窗口（隐藏），供切换会话前收口。
fn dismiss_mini(app: &AppHandle) {
    let mini_label = { registry().mini_label.take() };
    if let Some(label) = mini_label {
        if let Some(main) = app.get_window("main") {
            if let Some(page) = app.get_webview(&label) {
                let _ = page.reparent(&main);
                let _ = page.hide();
            }
        }
        if let Some(mini) = app.get_window("m0-mini") {
            let _ = mini.close();
        }
    }
}

/// 让小窗里的页面跟随窗口尺寸：WebView2 子窗口铺满除顶部拖动条外的客户区。
fn sync_mini_page_bounds(app: &AppHandle) {
    let Some(window) = app.get_window("m0-mini") else { return; };
    let label = { registry().mini_label.clone() };
    let Some(label) = label else { return; };
    let Some(page) = app.get_webview(&label) else { return; };
    let Ok(size) = window.inner_size() else { return; };
    let height = size.height.saturating_sub(MINI_BAR_H).max(1);
    if let Err(error) = page.set_bounds(Rect {
        position: PhysicalPosition::new(0, MINI_BAR_H as i32).into(),
        size: PhysicalSize::new(size.width, height).into(),
    }) {
        crate::log_error(&format!("M0 小窗同步页面 bounds 失败：{error}"));
    }
}

/// 长按小窗图钉后进入系统级拖窗循环（等价于拖标题栏）。
fn start_mini_drag(app: &AppHandle) {
    if PINNED.load(std::sync::atomic::Ordering::Relaxed) { return; }
    let Some(window) = app.get_window("m0-mini") else { return; };
    let Ok(hwnd) = window.hwnd() else { return; };
    unsafe {
        let _ = ReleaseCapture();
        SendMessageW(
            hwnd,
            WM_NCLBUTTONDOWN,
            Some(WPARAM(HTCAPTION as usize)),
            Some(LPARAM(0)),
        );
    }
}

/// 把指定会话的页面子视图移到独立小窗（同一 WebView，页面状态不丢）。
fn open_mini(app: &AppHandle, surface_id: &str) {
    let app = app.clone();
    let surface_id = surface_id.to_string();
    std::thread::spawn(move || {
        let label = {
            let reg = registry();
            reg.sessions.get(&surface_id).map(|session| session.label.clone())
        };
        let Some(label) = label else { return; };
        let snapshot = capture_snapshot_for(&app, &label);
        let runner = app.clone();
        let _ = runner.run_on_main_thread(move || open_mini_now(&app, &surface_id, snapshot));
    });
}

fn open_mini_now(app: &AppHandle, surface_id: &str, snapshot: Option<String>) {
    if app.get_window("m0-mini").is_some() { return; }
    let Some(info) = registry().sessions.get(surface_id).cloned() else { return; };
    let Some(page) = app.get_webview(&info.label) else { return; };
    let mini = WindowBuilder::new(app, "m0-mini").title("小窗").decorations(false)
        .always_on_top(true).focused(true).inner_size(360., 260.).position(820., 360.).build();
    let Ok(mini) = mini else { crate::log_error("M0 小窗创建失败"); return; };
    // 小窗尺寸变化时同步页面 bounds；Tauri 的 Resized 事件与下面的轮询互为兜底，
    // 避免用户拖拽调整小窗时 WebView2 停留旧宽度导致内容被裁剪。
    let resize_app = app.clone();
    mini.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Resized(_)) {
            sync_mini_page_bounds(&resize_app);
        }
    });
    // 固定态：小窗分层，移出淡出、移入恢复（仅在固定后生效）。
    let mini_hwnd = mini.hwnd().ok();
    if let Some(hwnd) = mini_hwnd {
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED.0 as isize);
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
        }
    }
    {
        let mut reg = registry();
        reg.mini_label = Some(info.label.clone());
        if let Some(session) = reg.sessions.get_mut(surface_id) {
            session.minimized = true;
        }
        if reg.active.as_deref() == Some(surface_id) {
            reg.active = None;
        }
    }
    match page.reparent(&mini) {
        Ok(()) => crate::log_line("M0 reparent 到独立小窗"),
        Err(error) => crate::log_error(&format!("M0 reparent 到小窗失败 {error}")),
    }
    sync_mini_page_bounds(app);
    let Some(hwnd) = mini_hwnd else {
        let _ = mini.set_focus();
        notify_event(app, &info, true, snapshot);
        return;
    };
    // 指针轮询同时负责固定态淡入淡出与窗口尺寸变化兜底（Resized 丢失也能重排页面）。
    let watch = app.clone();
    let raw = hwnd.0 as isize;
    std::thread::spawn(move || {
        let mut last_size = (0i32, 0i32);
        while watch.get_window("m0-mini").is_some() {
            let (mut point, mut rect, mut client) =
                (POINT::default(), RECT::default(), RECT::default());
            let target = HWND(raw as *mut _);
            unsafe {
                if GetCursorPos(&mut point).is_err() || GetWindowRect(target, &mut rect).is_err() { break; }
                let inside = point.x >= rect.left && point.x < rect.right
                    && point.y >= rect.top && point.y < rect.bottom;
                let alpha = if !PINNED.load(std::sync::atomic::Ordering::Relaxed) || inside { 255 } else { 0 };
                let _ = SetLayeredWindowAttributes(target, COLORREF(0), alpha, LWA_ALPHA);
                if GetClientRect(target, &mut client).is_ok() {
                    let size = (client.right - client.left, client.bottom - client.top);
                    if size != last_size {
                        last_size = size;
                        sync_mini_page_bounds(&watch);
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    });
    let _ = mini.set_focus();
    // 主窗口折叠成浮标：前端据此渲染对应会话的 SurfaceBadge。
    notify_event(app, &info, true, snapshot);
}

/// 切换前台前把旧前台抓图、隐藏并回发最小化事件（保留页面状态）。
fn hide_session_for_switch(app: &AppHandle, old_id: &str) {
    let Some(info) = registry().sessions.get(old_id).cloned() else { return; };
    if info.minimized || !info.ready { return; }
    let snapshot = capture_snapshot_for(app, &info.label);
    if let Some(page) = app.get_webview(&info.label) {
        let _ = page.hide();
    }
    if let Some(session) = registry().sessions.get_mut(old_id) {
        session.minimized = true;
    }
    notify_event(app, &info, true, snapshot);
}

/// 从注册表移除并清理一个会话的窗口、皮肤与代理引用；`emit_closed` 控制是否通知前端。
fn remove_session_internal(app: &AppHandle, surface_id: &str, emit_closed: bool) -> Option<SessionInfo> {
    let removed = {
        let mut reg = registry();
        let info = reg.sessions.remove(surface_id)?;
        if reg.active.as_deref() == Some(surface_id) {
            reg.active = None;
        }
        let was_mini = reg.mini_label.as_deref() == Some(info.label.as_str());
        if was_mini {
            reg.mini_label = None;
        }
        (info, reg.sessions.values().cloned().collect::<Vec<_>>(), was_mini)
    };
    let (info, remaining, was_mini) = removed;
    if was_mini {
        if let Some(mini) = app.get_window("m0-mini") {
            let _ = mini.close();
        }
    }
    crate::plugins::skin::retire_window(app, &info.label);
    if let Some(page) = app.get_webview(&info.label) {
        let _ = page.close();
    }
    if let Some(setup) = info.browser.as_ref() {
        let shared = remaining
            .iter()
            .any(|session| session.browser.as_ref().is_some_and(|browser| browser.keeps_browser_proxy(setup)));
        if !shared {
            crate::surface_network::release_browser_proxy(setup);
        }
    }
    if emit_closed {
        notify_event(app, &info, false, None);
    }
    Some(info)
}

/// 打开或复用同窗页面子视图；同自然键（插件 + 实例）复用同一会话。
pub fn open(
    app: &AppHandle,
    raw_url: &str,
    plugin_id: &str,
    instance_id: &str,
    resolution_id: Option<&str>,
    _title: Option<&str>,
    session_id: &str,
) -> Result<serde_json::Value, String> {
    let url = sanitize_url(raw_url)?;
    let setup = crate::surface_network::browser_setup(app, plugin_id, instance_id)?;

    // 1. 同自然键已存在：复用页面；网络环境变化时按新会话重建
    let existing = {
        let reg = registry();
        reg.sessions
            .values()
            .find(|session| session.plugin == plugin_id && session.instance == instance_id)
            .cloned()
    };
    if let Some(info) = existing {
        if !info.ready {
            // 正在异步创建：同键合并，更新会话编号并置为前台
            let old_active = {
                let mut reg = registry();
                reg.clock += 1;
                let clock = reg.clock;
                if let Some(session) = reg.sessions.get_mut(&info.surface_id) {
                    session.session = session_id.to_string();
                    session.last_used = clock;
                }
                let old = reg.active.clone().filter(|id| id != &info.surface_id);
                reg.active = Some(info.surface_id.clone());
                old
            };
            dismiss_mini(app);
            if let Some(old_id) = old_active {
                hide_session_for_switch(app, &old_id);
            }
            return Ok(serde_json::json!({
                "accepted": true, "reused": true, "embedded": true,
                "sessionId": session_id, "surfaceId": info.surface_id,
            }));
        }
        let same_browser = info.browser.as_ref() == Some(&setup);
        if same_browser {
            let (old_active, label) = {
                let mut reg = registry();
                reg.clock += 1;
                let clock = reg.clock;
                let label = info.label.clone();
                if let Some(session) = reg.sessions.get_mut(&info.surface_id) {
                    session.session = session_id.to_string();
                    session.minimized = false;
                    session.last_used = clock;
                }
                let old = reg.active.clone().filter(|id| id != &info.surface_id);
                reg.active = Some(info.surface_id.clone());
                (old, label)
            };
            dismiss_mini(app);
            if let Some(old_id) = old_active {
                hide_session_for_switch(app, &old_id);
            }
            let page = app.get_webview(&label).ok_or("沉浸视图未就绪")?;
            // 皮肤门：在导航前确定是否放行，失败也不能阻塞页面本身。
            prepare_skin(app, &label, resolution_id, plugin_id);
            let _ = page.set_bounds(full_bounds(app));
            let _ = page.show();
            if page.url().map(|current| current.as_str() != url.as_str()).unwrap_or(true) {
                page.navigate(url).map_err(|error| format!("沉浸页导航失败：{error}"))?;
            }
            return Ok(serde_json::json!({
                "accepted": true, "reused": true, "embedded": true,
                "sessionId": session_id, "surfaceId": info.surface_id,
            }));
        }
        // 网络方案变化：清理旧会话，按新方案重建（新 surfaceId）
        dismiss_mini(app);
        remove_session_internal(app, &info.surface_id, false);
    }

    // 2. 新会话：异步创建子视图（后台重试旧环境释放，失败发 openFailed）
    dismiss_mini(app);
    let (info, old_active) = {
        let mut reg = registry();
        if reg.sessions.len() >= MAX_SESSIONS {
            return Err(format!("最多同时打开 {MAX_SESSIONS} 个沉浸页会话，请先关闭一个浮标"));
        }
        reg.next_id += 1;
        reg.clock += 1;
        let id = format!("surface-{}", reg.next_id);
        let label = format!("{}{}", SURFACE_LABEL_PREFIX, reg.next_id);
        let info = SessionInfo {
            surface_id: id.clone(),
            label,
            plugin: plugin_id.to_string(),
            instance: instance_id.to_string(),
            session: session_id.to_string(),
            minimized: false,
            ready: false,
            browser: Some(setup.clone()),
            last_used: reg.clock,
        };
        reg.sessions.insert(id.clone(), info.clone());
        let old = reg.active.clone().filter(|value| value != &id);
        reg.active = Some(id);
        (info, old)
    };
    if let Some(old_id) = old_active {
        hide_session_for_switch(app, &old_id);
    }

    let app_handle = app.clone();
    let info_worker = info.clone();
    let url_worker = url.clone();
    let plugin_worker = plugin_id.to_string();
    let resolution_worker = resolution_id.map(str::to_owned);
    let setup_worker = setup.clone();
    std::thread::spawn(move || {
        let result: Result<(), String> = (|| {
            let window = app_handle.get_window("main").ok_or("主窗口未就绪")?;
            let page = recreate_surface_label(&app_handle, &window, &info_worker.label, Some(&setup_worker))?;
            let _ = page.hide();
            // 会话可能已在创建期间被关闭：回收刚建好的子视图
            if !registry().sessions.contains_key(&info_worker.surface_id) {
                let _ = page.close();
                return Ok(());
            }
            prepare_skin(&app_handle, &info_worker.label, resolution_worker.as_deref(), &plugin_worker);
            let _ = page.set_bounds(full_bounds(&app_handle));
            let _ = page.show();
            if page.url().map(|current| current.as_str() != url_worker.as_str()).unwrap_or(true) {
                page.navigate(url_worker).map_err(|error| format!("沉浸页导航失败：{error}"))?;
            }
            if let Some(session) = registry().sessions.get_mut(&info_worker.surface_id) {
                session.ready = true;
            }
            Ok(())
        })();
        if let Err(message) = result {
            let removed = {
                let mut reg = registry();
                let removed = reg.sessions.remove(&info_worker.surface_id);
                if removed.is_some() {
                    if reg.active.as_deref() == Some(info_worker.surface_id.as_str()) {
                        reg.active = None;
                    }
                }
                removed
            };
            if removed.is_some() {
                if let Some(setup) = info_worker.browser.as_ref() {
                    crate::surface_network::release_browser_proxy(setup);
                }
                emit_open_failed(&app_handle, &info_worker, &message);
            }
        }
    });
    Ok(serde_json::json!({
        "accepted": true, "reused": false, "embedded": true,
        "sessionId": session_id, "surfaceId": info.surface_id,
    }))
}

/// 折叠：先抓当前画面，再隐藏子视图并保留页面状态；前端据此渲染浮标。
pub fn minimize(app: &AppHandle, surface_id: Option<&str>) -> serde_json::Value {
    let target = {
        let reg = registry();
        surface_id
            .map(str::to_owned)
            .or_else(|| reg.active.clone())
            .or_else(|| reg.sessions.keys().next().cloned())
    };
    let Some(target) = target else { return serde_json::json!({ "minimized": false }); };
    let Some(info) = registry().sessions.get(&target).cloned() else {
        return serde_json::json!({ "minimized": false });
    };
    let surface_id = info.surface_id.clone();
    let app = app.clone();
    std::thread::spawn(move || {
        let snapshot = capture_snapshot_for(&app, &info.label);
        let runner = app.clone();
        let _ = runner.run_on_main_thread(move || {
            if let Some(page) = app.get_webview(&info.label) {
                let _ = page.hide();
            }
            {
                let mut reg = registry();
                if let Some(session) = reg.sessions.get_mut(&info.surface_id) {
                    session.minimized = true;
                }
                if reg.active.as_deref() == Some(info.surface_id.as_str()) {
                    reg.active = None;
                }
            }
            notify_event(&app, &info, true, snapshot);
            crate::log_line(&format!("M0 折叠沉浸视图 {}", info.surface_id));
        });
    });
    serde_json::json!({ "minimized": true, "surfaceId": surface_id })
}

/// 恢复指定折叠会话为前台：旧前台折叠保活，目标置前显示。
pub fn show(app: &AppHandle, surface_id: &str) -> serde_json::Value {
    let id = surface_id.trim();
    let Some(info) = registry().sessions.get(id).cloned() else {
        return serde_json::json!({ "ok": false });
    };
    let old_active = {
        let mut reg = registry();
        reg.clock += 1;
        let clock = reg.clock;
        if let Some(session) = reg.sessions.get_mut(id) {
            session.minimized = false;
            session.last_used = clock;
        }
        let old = reg.active.clone().filter(|value| value != id);
        reg.active = Some(id.to_string());
        old
    };
    dismiss_mini(app);
    if let Some(old_id) = old_active {
        hide_session_for_switch(app, &old_id);
    }
    if let Some(page) = app.get_webview(&info.label) {
        let _ = page.set_bounds(full_bounds(app));
        let _ = page.show();
    }
    serde_json::json!({ "ok": true, "surfaceId": info.surface_id })
}

/// 关闭指定会话：隐藏/销毁页面，回发关闭事件并释放本地代理与浏览器环境。
pub fn close(app: &AppHandle, surface_id: Option<&str>) -> serde_json::Value {
    let target = {
        let reg = registry();
        surface_id
            .map(str::to_owned)
            .or_else(|| reg.active.clone())
            .or_else(|| reg.sessions.keys().next().cloned())
    };
    let Some(target) = target else { return serde_json::json!({ "closed": false }); };
    match remove_session_internal(app, &target, true) {
        Some(info) => {
            crate::log_line(&format!("M0 关闭沉浸视图 {}", info.surface_id));
            serde_json::json!({ "closed": true, "surfaceId": info.surface_id })
        }
        None => serde_json::json!({ "closed": false }),
    }
}
