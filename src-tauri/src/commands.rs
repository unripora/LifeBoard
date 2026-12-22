//! Tauri 命令层（Phase 3.3 / 3.5）。
//!
//! 极小的可信面：
//! - `bridge_call`：只允许主窗口调用，且拒绝 `shell.*` / `core.*`；
//! - `shell_frontend_ready`：前端事件监听注册完成后的独立握手；
//! - `shell_capabilities`：平台能力快照（D10），只控制界面显隐；
//! - `core_retry` / `app_exit`：管理命令，同样只允许主窗口。
//!
//! `bridge_call` 返回核心原样的 `{ok,result|error}`，由 TS 适配器解包；
//! 传输层失败（核心未装配/权限拒绝）走 `Err`，与业务失败区分。

use crate::core_host::{self, HostState};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, Webview};

pub(crate) const BRIDGE_EVENT: &str = "lifeboard:bridge";
/// 核心未就绪时 `bridge_call` 最多等待的时长。
const CORE_READY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

fn ensure_main(webview: &Webview) -> Result<(), String> {
    if webview.label() == "main" {
        Ok(())
    } else {
        Err("权限不足：只有主窗口可以调用".to_string())
    }
}

/// 会改变 skin 授权或插件包的方法：调用核心前先结束原生皮肤会话。
///
/// `plugin.enabled` 只在停用时算；重新启用不需要打断当前会话。
fn invalidates_skin(method: &str, params: Option<&Value>) -> bool {
    match method {
        "surface.skin.auth.revoke"
        | "plugin.uninstall"
        | "plugin.install"
        | "plugin.overwrite"
        | "plugin.clearData" => true,
        "plugin.enabled" => {
            params
                .and_then(|value| value.get("enabled"))
                .and_then(Value::as_bool)
                == Some(false)
        }
        _ => false,
    }
}

#[tauri::command]
pub async fn bridge_call(
    app: AppHandle,
    webview: Webview,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    ensure_main(&webview)?;
    if method.starts_with("shell.") || method.starts_with("core.") {
        return Err(format!("禁止从页面调用管理方法：{method}"));
    }
    let method_for_log = method.clone();
    // 沉浸容器不依赖 Rust 核心：放在 wait_ready 之前，核心未就绪也能开窗。
    // 方法名与 Android 一致，Web 侧因此不需要平台分支。
    if method.starts_with("surface.container.") {
        let started = std::time::Instant::now();
        // 与核心派发一致：失败也是正常回包，统一包成 {ok,result|error} 信封。
        // 前端 TS 适配器只认信封，裸值会被当成「业务桥返回未知错误」。
        let value = match dispatch_surface_container(&app, &method, params.as_ref()) {
            Ok(result) => lifeboard_core::bridge::envelope_ok(result),
            Err(message) => lifeboard_core::bridge::envelope_err(
                &lifeboard_core::bridge::BridgeError::new("surface_container", message),
            ),
        };
        if started.elapsed().as_millis() >= 200 {
            crate::log_line(&format!(
                "bridge: {method} 耗时 {} ms",
                started.elapsed().as_millis()
            ));
        }
        return Ok(value);
    }
    // 沉浸页本地 CA 的查看/安装/卸载：与容器一样不依赖 Rust 核心，
    // 核心未就绪时也能在设置页处理证书。
    if method.starts_with("surface.cert.") {
        let value = match dispatch_surface_cert(&app, &method) {
            Ok(result) => lifeboard_core::bridge::envelope_ok(result),
            Err(message) => lifeboard_core::bridge::envelope_err(
                &lifeboard_core::bridge::BridgeError::new("surface_cert", message),
            ),
        };
        return Ok(value);
    }
    // Phase 4：本地恢复暂存后由前端触发重启；先关闭旧核心释放数据库/文件锁，
    // 再重新装配（open 会先应用 restore-pending 再打开数据库）。
    if method == "app.restart" {
        let core_app = app.clone();
        let opened = tauri::async_runtime::spawn_blocking(move || {
            let mut last_error = String::new();
            for _ in 0..30 {
                core_app.state::<HostState>().clear();
                match core_host::open(&core_app) {
                    Ok(opened) => return Ok(opened),
                    Err(error) if error.contains("单写者") || error.contains("打开数据库") => {
                        last_error = error;
                        std::thread::sleep(std::time::Duration::from_millis(100));
                    }
                    Err(error) => return Err(error),
                }
            }
            Err(last_error)
        })
        .await
        .map_err(|error| format!("核心调度失败：{error}"))?;
        return match opened {
            Ok(opened) => {
                app.state::<HostState>().replace(opened);
                crate::emit_core_ready(&app);
                Ok(lifeboard_core::bridge::envelope_ok(
                    json!({ "restarting": false }),
                ))
            }
            Err(error) => {
                app.state::<HostState>().fail(&error);
                Ok(lifeboard_core::bridge::envelope_err(
                    &lifeboard_core::bridge::BridgeError::new("APP_RESTART_FAILED", error),
                ))
            }
        };
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        // 窗口先于核心创建：首批调用等装配结束（失败立即带原因返回），不直接报错
        let host = app
            .state::<HostState>()
            .wait_ready(CORE_READY_TIMEOUT)?;
        let started = std::time::Instant::now();
        // 撤销授权、卸载、停用、覆盖安装与清数据会改变皮肤授权或包内容：
        // 原生注入会话必须先失效并移除，不能等下一次进入才处理。
        if invalidates_skin(&method, params.as_ref()) {
            crate::plugins::skin::retire_all(&app);
        }
        // skin 注入/清理需要 WebView2 所有权，由桌面壳在核心之外分流；
        // 来源验证（仅主窗口）已在上方完成，与核心方法共用同一信封。
        let value = if crate::plugins::skin::handles(&method) {
            let registry = host.plugin_registry();
            crate::plugins::skin::dispatch(&app, registry.as_deref(), &method, params.as_ref())
        } else if method == "network.diagnose" {
            match host.plugin_registry() {
                Some(registry) => match crate::network_diag::diagnose(registry.settings(), params.as_ref()) {
                    Ok(payload) => lifeboard_core::bridge::envelope_ok(payload),
                    Err(message) => lifeboard_core::bridge::envelope_err(
                        &lifeboard_core::bridge::BridgeError::new("network_diag", message),
                    ),
                },
                None => lifeboard_core::bridge::envelope_err(
                    &lifeboard_core::bridge::BridgeError::new("network_diag", "插件设置不可用"),
                ),
            }
        } else {
            host.call(&method, params.as_ref())
        };
        Ok::<_, String>((value, started.elapsed()))
    })
    .await
    .map_err(|error| format!("核心调度失败：{error}"))??;
    let (value, elapsed) = result;
    // 慢调用落到壳日志：插件页/详情页卡顿时能直接看出是哪个桥方法、耗了多久
    if elapsed.as_millis() >= 200 {
        crate::log_line(&format!(
            "bridge: {method_for_log} 耗时 {} ms",
            elapsed.as_millis()
        ));
    }
    Ok(value)
}

/// 平台能力快照（D10）。
///
/// 与 `shell_frontend_ready` 同类：管理命令，不属于 `BridgeContract` 的业务方法。
/// 前端首屏读取它决定入口显隐；能力声明只控制显隐，不代替授权。
#[tauri::command]
pub fn shell_capabilities(webview: Webview) -> Result<Value, String> {
    ensure_main(&webview)?;
    Ok(capabilities_value(
        platform_name(),
        crate::tray_available(),
        lifeboard_core::CORE_VERSION,
    ))
}

/// 前端报错落盘（页面异常 / Promise 未处理拒绝 / 启动阶段自检）。
///
/// 页面里的错误默认只进 DevTools 控制台，用户看不到、事后也拿不到；
/// 这个管理命令把它们并进同一个 `shell.log`，与 Rust 侧日志按时间对齐。
/// 只接受主窗口调用，并截断超长内容，避免前端把日志写爆。
#[tauri::command]
pub fn shell_log(webview: Webview, level: String, message: String) -> Result<(), String> {
    ensure_main(&webview)?;
    let level = match level.to_ascii_uppercase().as_str() {
        "ERROR" | "WARN" | "INFO" => level.to_ascii_uppercase(),
        _ => "INFO".to_string(),
    };
    let message = if message.chars().count() > 4000 {
        message.chars().take(4000).collect::<String>() + "…（已截断）"
    } else {
        message
    };
    crate::log_at(&level, &format!("web: {message}"));
    Ok(())
}

fn platform_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "unknown"
    }
}

/// 组装能力快照（与平台副作用解耦，便于单测）。
///
/// `tray` 由调用方传入真实可用性；其余能力按桌面壳已落实的事实声明。
fn capabilities_value(platform: &str, tray: bool, core_version: &str) -> Value {
    let tray_state = if tray { "available" } else { "unavailable" };
    json!({
        "protocol": 1,
        "platform": platform,
        "coreVersion": core_version,
        "shellVersion": format!("tauri/{}", env!("CARGO_PKG_VERSION")),
        "capabilities": {
            // notify-rust 已接入发送；监听/无障碍/屏幕时长/托盘能力按平台事实上报
            "notice.send": { "state": "available", "since": 1 },
            "notice.listen": { "state": "unavailable", "since": 1 },
            "automation.accessibility": { "state": "unavailable", "since": 1 },
            "screenTime": { "state": "unavailable", "since": 1 },
            "tray": { "state": tray_state, "since": 1 },
            "scheduler": { "state": "available", "since": 1 },
            "secret.keystore": {
                "state": if cfg!(target_os = "windows") { "available" } else { "unavailable" },
                "since": 1
            },
            "lsposed": { "state": "unavailable", "since": 1 },
            // 桌面没有相机扫码入口，插件应按不可用隐藏扫码按钮
            "barcode.scan": { "state": "unavailable", "since": 1 }
        }
    })
}

#[tauri::command]
pub fn shell_frontend_ready(webview: Webview) -> Result<(), String> {
    ensure_main(&webview)?;
    crate::log_line("shell: 前端就绪（shell_frontend_ready）");
    Ok(())
}

#[tauri::command]
pub async fn core_retry(
    app: AppHandle,
    host: State<'_, HostState>,
    webview: Webview,
) -> Result<(), String> {
    ensure_main(&webview)?;
    host.begin();
    let core_app = app.clone();
    let opened = tauri::async_runtime::spawn_blocking(move || core_host::open(&core_app))
        .await
        .map_err(|error| format!("核心调度失败：{error}"))
        .and_then(|result| result);
    match opened {
        Ok(opened) => host.replace(opened),
        Err(error) => {
            host.fail(&error);
            return Err(error);
        }
    }
    crate::emit_core_ready(&app);
    Ok(())
}

#[tauri::command]
pub async fn app_exit(app: AppHandle, host: State<'_, HostState>, webview: Webview) -> Result<(), String> {
    ensure_main(&webview)?;
    host.clear();
    app.exit(0);
    Ok(())
}

/// 托盘「退出」：非命令入口，按当前核心模式有序停止
pub fn request_exit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        app.state::<HostState>().clear();
        app.exit(0);
    });
}

/// 核心失败时推给前端，由前端显示错误页/重试
pub fn emit_core_failed(app: &AppHandle, message: &str) {
    crate::log_line(&format!("core: failed {message}"));
    let payload = json!({
        "event": "core.failed",
        "payload": { "message": message },
    });
    let _ = app.emit_to(tauri::EventTarget::webview("main"), BRIDGE_EVENT, payload);
    // 同时保留窗口可操作（不因核心失败而白屏不可见）
    if let Some(window) = crate::main_window(app) {
        let _ = window.show();
    }
}

/// 桥方法 `surface.container.*` 的桌面实现。
///
/// 方法名与 Android 的 `BridgeContract` 完全一致，Web 侧只需一条
/// `bridge.call('surface.container.open', …)`，不再按平台分流。
/// 只做参数解包与转发，窗口行为仍由 [crate::surface_window] 负责。
pub fn dispatch_surface_container(
    app: &AppHandle,
    method: &str,
    params: Option<&Value>,
) -> Result<Value, String> {
    // 同窗实验构建把容器换成主窗口子视图；默认构建仍走独立窗口。
    #[cfg(feature = "immersive-m0")]
    use crate::immersive_m0 as surface_impl;
    #[cfg(not(feature = "immersive-m0"))]
    use crate::surface_window as surface_impl;
    let params = params.cloned().unwrap_or(Value::Null);
    let text = |key: &str| -> Option<String> {
        params
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    match method {
        "surface.container.open" => {
            let url = text("url").ok_or("缺少 url")?;
            let plugin_id = text("pluginId").ok_or("缺少 pluginId")?;
            surface_impl::open(
                app,
                &url,
                &plugin_id,
                text("instanceId").as_deref().unwrap_or_default(),
                text("resolutionId").as_deref(),
                text("title").as_deref(),
                text("sessionId").as_deref().unwrap_or_default(),
            )
        }
        // 多会话：minimize/close 按 surfaceId 定向，缺省作用于当前前台会话
        "surface.container.minimize" => {
            let surface_id = text("surfaceId");
            Ok(surface_impl::minimize(app, surface_id.as_deref()))
        }
        "surface.container.close" => {
            let surface_id = text("surfaceId");
            Ok(surface_impl::close(app, surface_id.as_deref()))
        }
        "surface.container.show" => {
            let surface_id = text("surfaceId").ok_or("缺少 surfaceId")?;
            Ok(surface_impl::show(app, &surface_id))
        }
        other => Err(format!("未知方法：{other}")),
    }
}

/// 桥方法 `surface.cert.*` 的桌面实现。
///
/// 只暴露「看状态 / 安装 / 卸载」三个动作，且安装与卸载都必须由用户在设置页
/// 显式点击触发；宿主不会在打开沉浸页时自动信任自签根证书。
pub fn dispatch_surface_cert(app: &AppHandle, method: &str) -> Result<Value, String> {
    match method {
        "surface.cert.status" => crate::surface_ca::status(app),
        "surface.cert.install" => crate::surface_ca::install(app),
        "surface.cert.uninstall" => crate::surface_ca::uninstall(app),
        other => Err(format!("未知方法：{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Windows 能力矩阵：Android 专属入口必须隐藏，桌面已有能力必须如实声明。
    #[test]
    fn windows_capabilities_hide_android_only_entries() {
        let value = capabilities_value("windows", true, lifeboard_core::CORE_VERSION);
        assert_eq!(value["protocol"], 1);
        assert_eq!(value["platform"], "windows");

        let caps = &value["capabilities"];
        assert_eq!(caps["notice.listen"]["state"], "unavailable");
        assert_eq!(caps["barcode.scan"]["state"], "unavailable");
        assert_eq!(caps["automation.accessibility"]["state"], "unavailable");
        assert_eq!(caps["screenTime"]["state"], "unavailable");
        assert_eq!(caps["notice.send"]["state"], "available");
        assert_eq!(caps["tray"]["state"], "available");
        assert_eq!(caps["scheduler"]["state"], "available");
    }

    /// 托盘创建失败时不能谎报可用，否则 Web 端会显示点不动的托盘入口。
    #[test]
    fn tray_failure_is_reported_truthfully() {
        let value = capabilities_value("windows", false, "");
        assert_eq!(value["capabilities"]["tray"]["state"], "unavailable");
    }
}
