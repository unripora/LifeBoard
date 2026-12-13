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
    target: Option<Target>,
    minimized: bool,
}

impl WindowState {
    fn opened(&mut self, target: Target, created: bool) -> u64 {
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
        }
        Some(message)
    }
}

static WINDOW: std::sync::LazyLock<std::sync::Mutex<WindowState>> =
    std::sync::LazyLock::new(Default::default);

fn state() -> std::sync::MutexGuard<'static, WindowState> {
    WINDOW.lock().unwrap_or_else(|error| error.into_inner())
}

fn notify(app: &AppHandle, generation: u64, minimized: bool) {
    let message = state().event(generation, minimized);
    if let Some(message) = message {
        if !minimized {
            crate::plugins::skin::drop_window(SURFACE_LABEL);
        }
        if let Err(error) = app.emit_to(MAIN_LABEL, crate::commands::BRIDGE_EVENT, message) {
            crate::log_error(&format!("沉浸窗口事件发送失败：{error}"));
        }
    }
}

/// WebView2 启动参数：代理部分严格对齐设置页的三档（`proxy_mode`）。
///
/// | 档 | 参数 | 说明 |
/// |---|---|---|
/// | `system` | 不加代理标志 | WebView2 原生读 WinINET（ProxyEnable / ProxyServer / ProxyOverride / PAC） |
/// | `off` | `--no-proxy-server` | 强制直连，覆盖系统代理 |
/// | `manual` | `--proxy-server=<proxy_url>` | 手动指定，支持 http / socks5 |
///
/// ⚠️ 必须保留 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 里的原有参数（如调试端口），
/// 这个设置会**整段替换**环境变量而不是追加。
fn surface_browser_args(proxy: Option<&str>, direct: bool) -> String {
    let mut args: Vec<String> = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
        .map(|value| value.split_whitespace().map(str::to_string).collect())
        .unwrap_or_default();
    if !args.iter().any(|arg| arg == "--no-sandbox") {
        args.push("--no-sandbox".to_string());
    }
    args.retain(|arg| !arg.starts_with("--proxy-server") && arg != "--no-proxy-server");
    if direct {
        // 用户明确选「直连」：连系统代理也不用
        args.push("--no-proxy-server".to_string());
    } else if let Some(proxy) = proxy {
        args.push(format!("--proxy-server={proxy}"));
    }
    // proxy 为 None 且非 direct：跟随系统，不传任何代理标志
    args.join(" ")
}

/// 把 `proxy_mode` 解析成 WebView2 的代理参数（`None, false` = 原生跟随系统）。
fn browser_proxy(settings: &dyn lifeboard_core::platform::SettingsStore) -> (Option<String>, bool) {
    match settings.get(crate::plugins::proxy::MODE_KEY).trim() {
        crate::plugins::proxy::MODE_OFF => (None, true),
        crate::plugins::proxy::MODE_MANUAL => {
            let url = settings.get(crate::plugins::proxy::URL_KEY);
            let url = url.trim();
            // 手动但没填地址：按直连处理，避免拼出非法代理把请求全打死
            if url.is_empty() {
                (None, true)
            } else {
                (Some(normalize_proxy(url)), false)
            }
        }
        // 缺省、system 与未知值都交给 WebView2 原生跟随系统
        _ => (None, false),
    }
}

/// 补全协议头：设置里可能只写 `127.0.0.1:7890`，WebView2 需要带 scheme。
fn normalize_proxy(value: &str) -> String {
    let value = value.trim();
    if value.contains("://") {
        value.to_string()
    } else {
        format!("http://{value}")
    }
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
    resolution_id: Option<&str>,
    title: Option<&str>,
) -> Result<Value, String> {
    if plugin_id.trim().is_empty() {
        return Err("缺少插件 id".into());
    }
    let url = sanitize_url(raw_url)?;
    set_owner(plugin_id);
    if let Some(window) = app.get_webview_window(SURFACE_LABEL) {
        // 复用窗口：地址没变（折叠后恢复）就只显示，保留原页面的浏览状态；
        // 换了插件/地址才重新导航，并先补皮肤注册（只对未来文档生效）。
        let same = window
            .url()
            .map(|current| current.as_str() == url.as_str())
            .unwrap_or(false);
        if !same {
            inject_skin(app, resolution_id, plugin_id);
            window.navigate(url.clone()).map_err(|error| format!("沉浸页导航失败：{error}"))?;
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
            let _ = window.destroy();
            let blank = tauri::Url::parse("about:blank").map_err(|error| error.to_string())?;
            return open_new(app, url, plugin_id, resolution_id, title, blank);
        }
        // 宿主可能在折叠期间被移动/缩放过，恢复时重新贴齐客户区
        sync_to_main(app);
        let _ = window.set_focus();
        return Ok(json!({ "accepted": true, "reused": true }));
    }

    let blank = tauri::Url::parse("about:blank").map_err(|error| error.to_string())?;
    let result = open_new(app, url, plugin_id, resolution_id, title, blank);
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
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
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
        emit_bridge_event(
            app,
            EVENT_MINIMIZED,
            json!({ "pluginId": owner().unwrap_or_default(), "minimized": true }),
        );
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
    url: tauri::Url,
    plugin_id: &str,
    resolution_id: Option<&str>,
    title: Option<&str>,
    blank: tauri::Url,
) -> Result<Value, String> {
    let settings = app
        .state::<crate::core_host::HostState>()
        .wait_ready(std::time::Duration::from_millis(500))
        .ok()
        .and_then(|core| core.plugin_registry())
        .map(|registry| registry.settings());
    let (proxy, direct) = match &settings {
        Some(settings) => browser_proxy(&**settings),
        None => (None, false),
    };
    let args = surface_browser_args(proxy.as_deref(), direct);
    crate::log_line(&format!("surface_window: 浏览器参数 {args}"));
    let window = WebviewWindowBuilder::new(app, SURFACE_LABEL, WebviewUrl::External(blank))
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
        .additional_browser_args(&args)
        .build()
        .map_err(|error| format!("沉浸窗口创建失败：{error}"))?;

    // webview 子窗口不跟随父窗口移动：由父窗口的 move/resize 主动推过去。
    // 这里先对齐一次，避免首帧出现在屏幕左上角。
    sync_to_main(app);

    // 皮肤必须在首次导航前注册：WebView2 只对「之后创建」的文档执行脚本
    inject_skin(app, resolution_id, plugin_id);
    window.navigate(url).map_err(|error| format!("沉浸页导航失败：{error}"))?;

    // 关闭窗口时通知主窗口收口覆盖层
    let handle = app.clone();
    let owner = plugin_id.to_string();
    let owner_resized = owner.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Destroyed => {
            // 用户点窗口关闭：会话表里的 surface 注册已随窗口一起消失，直接丢弃记录
            crate::plugins::skin::drop_window(SURFACE_LABEL);
            emit_bridge_event(
                &handle,
                EVENT_CLOSED,
                json!({ "pluginId": owner, "minimized": false }),
            );
        }
        // 无边框窗口没有系统「最小化」按钮，折叠统一走 `surface.container.minimize`；
        // 这里只在窗口真的被外部最小化时补发事件（任务栏/系统快捷键仍可能触发）。
        tauri::WindowEvent::Resized(_) => {
            if let Some(window) = handle.get_webview_window(SURFACE_LABEL) {
                if window.is_minimized().unwrap_or(false) {
                    emit_bridge_event(
                        &handle,
                        EVENT_MINIMIZED,
                        json!({ "pluginId": owner_resized, "minimized": true }),
                    );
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

/// 最小化：把窗口缩到任务栏并回发 `surface.container.minimized`，主窗口据此折叠为浮标。
pub fn minimize(app: &AppHandle) -> Value {
    let Some(window) = app.get_webview_window(SURFACE_LABEL) else {
        return json!({ "minimized": false });
    };
    if window.minimize().is_err() {
        return json!({ "minimized": false });
    }
    if let Some(plugin_id) = owner() {
        let _ = app.emit(
            EVENT_MINIMIZED,
            json!({ "pluginId": plugin_id, "minimized": true }),
        );
    }
    json!({ "minimized": true })
}

/// 关闭当前沉浸窗口；没有窗口时幂等。
pub fn close(app: &AppHandle) -> Value {
    // 窗口销毁前先清掉 surface 窗口的皮肤注册，避免会话表残留脏句柄
    crate::plugins::skin::retire_window(app, SURFACE_LABEL);
    let closed = match app.get_webview_window(SURFACE_LABEL) {
        Some(window) => window.close().is_ok(),
        None => false,
    };
    json!({ "closed": closed })
}
