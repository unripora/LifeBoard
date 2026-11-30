//! Tauri 命令层（Phase 3.3 / 3.5）。
//!
//! 极小的可信面：
//! - `bridge_call`：只允许主窗口调用，且拒绝 `shell.*` / `core.*`；
//! - `shell_frontend_ready`：前端事件监听注册完成后的独立握手；
//! - `core_retry` / `app_exit`：管理命令，同样只允许主窗口。
//!
//! `bridge_call` 返回核心原样的 `{ok,result|error}`，由 TS 适配器解包；
//! 传输层失败（超时/核心退出/权限拒绝）走 `Err`，与业务失败区分。

use crate::core_process::{self, CoreState};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, Webview};

const BRIDGE_EVENT: &str = "lifeboard:bridge";

fn ensure_main(webview: &Webview) -> Result<(), String> {
    if webview.label() == "main" {
        Ok(())
    } else {
        Err("权限不足：只有主窗口可以调用".to_string())
    }
}

#[tauri::command]
pub async fn bridge_call(
    state: State<'_, CoreState>,
    webview: Webview,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    ensure_main(&webview)?;
    if method.starts_with("shell.") || method.starts_with("core.") {
        return Err(format!("禁止从页面调用管理方法：{method}"));
    }
    let process = {
        let guard = state.process.lock().unwrap();
        guard.clone()
    }
    .ok_or_else(|| "核心尚未启动".to_string())?;
    process.request(&method, params.unwrap_or(Value::Null)).await
}

#[tauri::command]
pub fn shell_frontend_ready(
    state: State<'_, CoreState>,
    app: AppHandle,
    webview: Webview,
) -> Result<(), String> {
    ensure_main(&webview)?;
    crate::log_line("shell: 前端就绪（shell_frontend_ready）");
    state.frontend_ready.store(true, std::sync::atomic::Ordering::SeqCst);
    // 握手前缓冲的业务事件在这里补发
    let buffered: Vec<Value> = {
        let mut buffer = state.buffered_events.lock().unwrap();
        buffer.drain(..).collect()
    };
    for payload in buffered {
        let _ = app.emit_to("main", BRIDGE_EVENT, payload);
    }
    Ok(())
}

#[tauri::command]
pub async fn core_retry(app: AppHandle, webview: Webview) -> Result<(), String> {
    ensure_main(&webview)?;
    core_process::start(&app).await
}

#[tauri::command]
pub async fn app_exit(app: AppHandle, webview: Webview) -> Result<(), String> {
    ensure_main(&webview)?;
    core_process::stop(&app).await;
    app.exit(0);
    Ok(())
}

/// 托盘「退出」：非命令入口，走同一条有序停止
pub fn request_exit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        core_process::stop(&app).await;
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
    let _ = app.emit_to("main", BRIDGE_EVENT, payload);
    // 同时保留窗口可操作（不因核心失败而白屏不可见）
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
    }
}
