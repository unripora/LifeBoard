use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

/// 独立沉浸窗口的固定 label：同一时刻只允许一个（与 Android `singleTask` 对齐）。
const SURFACE_LABEL: &str = "surface";
/// 主窗口 label：沉浸窗口跟随它的客户区。
const MAIN_LABEL: &str = "main";
/// 最小可用尺寸（逻辑像素）：再小网页就没法用了，此时宁可收掉窗口。
const MIN_WIDTH: f64 = 320.0;
const MIN_HEIGHT: f64 = 420.0;
/// 无边框 WebView2 的不可见边框（逻辑像素，按 100% 缩放实测值）。
/// 外框比客户区多出左侧与顶部各这么多，补偿后网页内容才能与宿主客户区对齐。
const BORDER_LEFT: i32 = 8;
const BORDER_TOP: i32 = 2;
/// 回发主窗口的事件名：与 Android 容器语义一致，经 `lifeboard:bridge` 全局通道
/// 投递，因此可以带点号（不经 Tauri `listen` 的事件名限制）。
const EVENT_CLOSED: &str = "surface.container.closed";
const EVENT_MINIMIZED: &str = "surface.container.minimized";
/// 控制条在宿主 WebView 中，独立窗口必须为它留出空间（逻辑像素）。
const CONTROLS_HEIGHT: f64 = 52.0;

#[derive(Debug, PartialEq, Eq)]
struct Target {
    plugin: String,
    instance: String,
    entry: tauri::Url,
}

/// 复用时更新目标，重建时换代。旧窗口销毁不能关闭新窗口，重复最小化只通知一次。
#[derive(Default)]
struct WindowState {
    generation: u64,
    session: u64,
    target: Option<Target>,
    minimized: bool,
    /// 当前窗口实际使用的浏览环境，用于判断能否安全复用同一 WebView2 环境。
    browser: Option<crate::surface_network::BrowserSetup>,
}

impl WindowState {
    fn opened(&mut self, target: Target, created: bool) -> u64 {
        if created || self.target.as_ref() != Some(&target) {
            self.session += 1;
        }
        if created {
            self.generation += 1;
        }
        self.target = Some(target);
        self.minimized = false;
        self.generation
    }

    fn event(&mut self, generation: u64, minimized: bool) -> Option<Value> {
        if generation != self.generation || (minimized && self.minimized) {
            return None;
        }
        let target = self.target.as_ref()?;
        let message = json!({
            "event": if minimized { EVENT_MINIMIZED } else { EVENT_CLOSED },
            "payload": { "pluginId": target.plugin, "minimized": minimized },
        });
        self.minimized = minimized;
        if !minimized {
            self.target = None;
            self.browser = None;
        }
        Some(message)
    }

    /// 主动重建窗口前先作废旧代次，避免旧窗口销毁事件误报为「用户关闭」。
    fn begin_rebuild(&mut self) {
        self.generation += 1;
        self.target = None;
        self.browser = None;
        self.minimized = false;
    }
}

static WINDOW: std::sync::LazyLock<std::sync::Mutex<WindowState>> =
    std::sync::LazyLock::new(Default::default);

fn state() -> std::sync::MutexGuard<'static, WindowState> {
    WINDOW.lock().unwrap_or_else(|error| error.into_inner())
}

/// 折叠保留会话，切换插件、实例、入口或重建窗口时令旧取数失效。
pub(crate) fn fetch_session(plugin: &str) -> Option<u64> {
    let current = state();
    (current.target.as_ref()?.plugin == plugin).then_some(current.session)
}

fn notify(app: &AppHandle, generation: u64, minimized: bool, snapshot: Option<String>) {
    let (mut message, release) = {
        let mut current = state();
        let browser = current.browser.clone();
        let message = current.event(generation, minimized);
        let release = if message.is_some() && !minimized { browser } else { None };
        (message, release)
    };
    if let Some(setup) = release {
        crate::surface_network::release_browser_proxy(&setup);
    }
    if let Some(message) = message.as_mut() {
        if minimized {
            if let Some(image) = snapshot.filter(|value| !value.is_empty()) {
                message["payload"]["snapshot"] = Value::String(image);
            }
        }
    }
    if let Some(message) = message {
        if !minimized {
            crate::plugins::skin::drop_window(SURFACE_LABEL);
        }
        if let Err(error) = app.emit_to(tauri::EventTarget::webview(MAIN_LABEL), crate::commands::BRIDGE_EVENT, message) {
            crate::log_error(&format!("沉浸窗口事件发送失败：{error}"));
        }
    }
}

/// 抓取沉浸窗口当前画面（需在后台线程调用，内部等待 WebView2 回调）。
fn capture_surface_snapshot(app: &AppHandle) -> Option<String> {
    let window = app.get_webview_window(SURFACE_LABEL)?;
    crate::surface_snapshot::capture_preview(
        |body| {
            window.with_webview(move |webview| {
                let core = unsafe { webview.controller().CoreWebView2() };
                if let Ok(core) = core {
                    body(&core);
                }
            })
        },
        std::time::Duration::from_millis(400),
    )
}

/// 校验打开参数：只接受 http(s)、带主机、无 userinfo。
/// 地址来自核心 `plugin.web.page`，已按 manifest 白名单解析过一次；
/// 这里是宿主边界上的二次兜底，避免前端传任意字符串进来。
fn sanitize_url(raw: &str) -> Result<tauri::Url, String> {
    let value = raw.trim();
    if value.is_empty() || value.len() > 2048 {
        return Err("沉浸页地址为空或过长".into());
    }
    let url: tauri::Url = value.parse().map_err(|_| "沉浸页地址不合法".to_string())?;
    match url.scheme() {
        "http" | "https" => {}
        _ => return Err("沉浸页只支持 http/https".into()),
    }
    if url.host_str().map(str::is_empty).unwrap_or(true) {
        return Err("沉浸页地址缺少主机".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("沉浸页地址不允许携带凭据".into());
    }
    Ok(url)
}

/// 打开（或复用）独立沉浸窗口；返回已接受的最小落点。
///
/// `resolution_id` 用于给该窗口注入插件皮肤：脚本注册在 surface 窗口的 WebView2 上，
/// 而不是主窗口，否则沉浸页拿不到包内 JS/CSS。
pub fn open(
    app: &AppHandle,
    raw_url: &str,
    plugin_id: &str,
    instance_id: &str,
    resolution_id: Option<&str>,
    title: Option<&str>,
    _session_id: &str,
) -> Result<Value, String> {
    if plugin_id.trim().is_empty() {
        return Err("缺少插件 id".into());
    }
    let url = sanitize_url(raw_url)?;
    let target = Target { plugin: plugin_id.into(), instance: instance_id.into(), entry: url.clone() };
    let blank = || tauri::Url::parse("about:blank").map_err(|error| error.to_string());
    if let Some(window) = app.get_webview_window(SURFACE_LABEL) {
        let (same_target, same_owner, existing_browser) = {
            let current = state();
            (
                current.target.as_ref() == Some(&target),
                current.target.as_ref().is_some_and(|t| t.plugin == target.plugin && t.instance == target.instance),
                current.browser.clone(),
            )
        };
        // 同一目标（折叠后恢复）：保留当前页面的浏览状态与打开时的网络方案。
        if !same_target {
            // 目标不同：读取新方案。同一插件实例的旧页面继续使用打开时的环境；
            // 不同插件实例需要各自的数据目录，环境不同则重建窗口。
            let setup = crate::surface_network::browser_setup(app, plugin_id, instance_id)?;
            let same_setup = existing_browser.as_ref() == Some(&setup);
            if same_owner || same_setup {
                if !same_setup {
                    crate::log_line(&format!(
                        "surface_window: 网络方案已变化，旧沉浸页保持原方案 plugin={}",
                        target.plugin
                    ));
                }
                inject_skin(app, resolution_id, plugin_id);
                window.navigate(url.clone()).map_err(|error| format!("沉浸页导航失败：{error}"))?;
            } else {
                crate::plugins::skin::retire_window(app, SURFACE_LABEL);
                if let Some(old) = existing_browser.as_ref() {
                    if !old.keeps_browser_proxy(&setup) {
                        crate::surface_network::release_replaced_proxy(old, &setup);
                    }
                }
                state().begin_rebuild();
                let _ = window.destroy();
                return open_new(app, target, resolution_id, title, blank()?, &setup);
            }
        }
        // 恢复必须真的可见：窗口被隐藏时 `unminimize` 对隐藏窗口无效，
        // 只 `show` 才把它拉回屏幕。show 成功但窗口仍不可见（WebView2 留下
        // 的隐藏句柄）时不能骗前端说「已开窗」，否则它不挂覆盖层，用户只看到空白。
        let _ = window.unminimize();
        let _ = window.show();
        if !window.is_visible().unwrap_or(false) {
            // 隐藏句柄已无法救回：先卸载旧 WebView（带皮肤注册与 DOM），
            // 再按新建路径重建，保证点一次就有界面
            crate::plugins::skin::retire_window(app, SURFACE_LABEL);
            state().begin_rebuild();
            let _ = window.destroy();
            let setup = match existing_browser {
                Some(setup) => setup,
                None => crate::surface_network::browser_setup(app, plugin_id, instance_id)?,
            };
            return open_new(app, target, resolution_id, title, blank()?, &setup);
        }
        state().opened(target, false);
        // 宿主可能在折叠期间被移动/缩放过，恢复时重新贴齐客户区
        sync_to_main(app);
        let _ = window.set_focus();
        return Ok(json!({ "accepted": true, "reused": true }));
    }

    let setup = crate::surface_network::browser_setup(app, plugin_id, instance_id)?;
    let result = open_new(app, target, resolution_id, title, blank()?, &setup);
    if result.is_err() {
        // 打开失败时清掉可能残留的窗口：WebView2 已建出来的隐藏窗口不销毁，
        // 下次打开会命中「复用但不可见」的死路。
        if let Some(window) = app.get_webview_window(SURFACE_LABEL) {
            let _ = window.destroy();
        }
    }
    result
}

/// 把沉浸窗口贴到主窗口客户区。
///
/// 沉浸窗口是独立的顶层 WebView2 窗口（不是 iframe：站点用 `X-Frame-Options`
/// 拒绝被嵌入），系统不会让它自动跟随父窗口，只能由主窗口的 move/resize 事件
/// 主动推送边界。坐标都用**物理像素**，避免 DPI 缩放时两次换算引入误差。
pub fn sync_to_main(app: &AppHandle) {
    let Some(main) = crate::main_window(app) else {
        return;
    };
    let Some(surface) = app.get_webview_window(SURFACE_LABEL) else {
        return;
    };
    // 主窗口最小化时它没有可用尺寸，此时同步会把沉浸窗口压成奇怪的大小
    if main.is_minimized().unwrap_or(false) {
        return;
    }
    let (Ok(scale), Ok(origin), Ok(size)) = (
        main.scale_factor(),
        main.inner_position(),
        main.inner_size(),
    ) else {
        return;
    };
    // 主窗口被缩到比最小尺寸还小时，沉浸页已无法正常显示：一并收掉，
    // 否则会看到一个被裁切、按钮都点不到的窗口
    let logical_w = f64::from(size.width) / scale;
    let logical_h = f64::from(size.height) / scale;
    if logical_w < MIN_WIDTH || logical_h < MIN_HEIGHT {
        let generation = state().generation;
        notify(app, generation, true, None);
        let _ = surface.hide();
        return;
    }
    // 无边框 WebView2 的客户区相对外框偏移左 8px、上 2px，但尺寸与外框一致。
    // 直接用宿主客户区坐标做 set_position 会整体右下偏，这里把偏移补回去，
    // 让网页内容正好盖住宿主客户区。
    let _ = surface.set_position(tauri::PhysicalPosition::new(
        origin.x - (f64::from(BORDER_LEFT) * scale).round() as i32,
        origin.y - (f64::from(BORDER_TOP) * scale).round() as i32,
    ));
    let _ = surface.set_size(tauri::PhysicalSize::new(size.width, size.height));
}

/// 新建 surface 窗口并导航；调用方保证此刻没有可复用的窗口。
fn open_new(
    app: &AppHandle,
    target: Target,
    resolution_id: Option<&str>,
    title: Option<&str>,
    blank: tauri::Url,
    browser: &crate::surface_network::BrowserSetup,
) -> Result<Value, String> {
    let plugin_id = &target.plugin.clone();
    let url = target.entry.clone();
    crate::log_line(&format!(
        "surface_window: 浏览器参数 {} 方案 {:?}",
        browser.args, browser.profile
    ));
    if let Some(dir) = &browser.data_dir {
        std::fs::create_dir_all(dir)
            .map_err(|error| format!("创建沉浸页数据目录失败：{error}"))?;
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let mut attempts = 0u32;
    let window = loop {
        attempts += 1;
        if let Some(stale) = app.get_webview_window(SURFACE_LABEL) {
            state().begin_rebuild();
            let _ = stale.destroy();
        }
        let mut builder = WebviewWindowBuilder::new(app, SURFACE_LABEL, WebviewUrl::External(blank.clone()))
            .title(title.filter(|value| !value.trim().is_empty()).unwrap_or("沉浸页"))
            // 外观对齐 Android：无系统边框与标题栏、不占任务栏，铺满宿主客户区。
            // 折叠/关闭入口沿用宿主覆盖层右上角的按钮（与 Android 悬浮控件一致）。
            .decorations(false)
            .skip_taskbar(true)
            .position(0.0, 0.0)
            .inner_size(430.0, 780.0)
            .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
            // 沉浸页要能真正走到外网：WebView2 对系统代理开关的读取不可靠（代理软件
            // 切开关后已创建的 WebView 不会刷新），这里显式声明代理，与主窗口一致。
            .additional_browser_args(&browser.args);
        if let Some(dir) = &browser.data_dir {
            builder = builder.data_directory(dir.clone());
        }
        match builder.build() {
            Ok(window) => break window,
            Err(error) => {
                let message = error.to_string();
                if !crate::surface_network::retryable_browser_start_error(&message) {
                    return Err(format!("沉浸窗口创建失败：{message}"));
                }
                if std::time::Instant::now() >= deadline {
                    if let Some(stale) = app.get_webview_window(SURFACE_LABEL) {
                        let _ = stale.destroy();
                    }
                    return Err(format!(
                        "沉浸窗口创建失败：{message}（旧浏览器环境尚未释放，请稍后重新打开）"
                    ));
                }
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
        }
    };
    if attempts > 1 {
        crate::log_line(&format!("surface_window: 等待旧浏览器环境释放后第 {attempts} 次重建成功"));
    }

    let generation = {
        let mut current = state();
        let generation = current.opened(target, true);
        current.browser = Some(browser.clone());
        generation
    };
    // webview 子窗口不跟随父窗口移动：由父窗口的 move/resize 主动推过去。
    // 这里先对齐一次，避免首帧出现在屏幕左上角。
    sync_to_main(app);

    // 皮肤必须在首次导航前注册：WebView2 只对「之后创建」的文档执行脚本
    inject_skin(app, resolution_id, plugin_id);
    window.navigate(url).map_err(|error| format!("沉浸页导航失败：{error}"))?;

    // 关闭窗口时通知主窗口收口覆盖层
    let handle = app.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Destroyed => notify(&handle, generation, false, None),
        // 无边框窗口没有系统「最小化」按钮，折叠统一走 `surface.container.minimize`；
        // 这里只在窗口真的被外部最小化时补发事件（任务栏/系统快捷键仍可能触发）。
        tauri::WindowEvent::Resized(_) => {
            if let Some(window) = handle.get_webview_window(SURFACE_LABEL) {
                if window.is_minimized().unwrap_or(false) {
                    notify(&handle, generation, true, None);
                }
            }
        }
        _ => {}
    });
    Ok(json!({ "accepted": true, "reused": false }))
}

/// 为 surface 窗口准备皮肤；无 resolutionId 时跳过（不注入、也不阻塞）。
fn inject_skin(app: &AppHandle, resolution_id: Option<&str>, plugin_id: &str) {
    let Some(id) = resolution_id.map(str::trim).filter(|id| !id.is_empty()) else {
        return;
    };
    let registry = {
        let state = app.state::<crate::core_host::HostState>();
        state
            .wait_ready(std::time::Duration::from_millis(500))
            .ok()
            .and_then(|core| core.plugin_registry())
    };
    let value = crate::plugins::skin::prepare_for_window(app, SURFACE_LABEL, registry.as_deref(), id);
    crate::log_line(&format!(
        "surface_window: 皮肤注入 plugin={plugin_id} state={}",
        value
            .get("result")
            .and_then(|result| result.get("state"))
            .and_then(Value::as_str)
            .unwrap_or("unknown")
    ));
}

/// 最小化：先抓当前画面回发 `surface.container.minimized`，再把窗口缩到任务栏。
/// 独立窗口路径仍是单实例；`surface_id` 仅为对齐多会话签名。
pub fn minimize(app: &AppHandle, _surface_id: Option<&str>) -> Value {
    if app.get_webview_window(SURFACE_LABEL).is_none() {
        return json!({ "minimized": false });
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let snapshot = capture_surface_snapshot(&app);
        let runner = app.clone();
        let _ = runner.run_on_main_thread(move || {
            let Some(window) = app.get_webview_window(SURFACE_LABEL) else {
                return;
            };
            let generation = state().generation;
            // 先发带快照的事件，避免窗口最小化触发 Resized 抢先发无快照版本
            notify(&app, generation, true, snapshot);
            let _ = window.minimize();
        });
    });
    json!({ "minimized": true })
}

/// 关闭当前沉浸窗口；没有窗口时幂等。
pub fn close(app: &AppHandle, _surface_id: Option<&str>) -> Value {
    // 窗口销毁前先清掉 surface 窗口的皮肤注册，避免会话表残留脏句柄
    crate::plugins::skin::retire_window(app, SURFACE_LABEL);
    let closed = match app.get_webview_window(SURFACE_LABEL) {
        Some(window) => window.close().is_ok(),
        None => false,
    };
    json!({ "closed": closed })
}

/// 独立窗口路径暂不支持多会话切换：恢复当前唯一窗口或返回未找到。
pub fn show(app: &AppHandle, _surface_id: &str) -> Value {
    match app.get_webview_window(SURFACE_LABEL) {
        Some(window) => {
            let _ = window.unminimize();
            let _ = window.show();
            sync_to_main(app);
            let _ = window.set_focus();
            json!({ "ok": true, "surfaceId": SURFACE_LABEL })
        }
        None => json!({ "ok": false }),
    }
}
