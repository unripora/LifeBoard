//! WebView2 原生注册与移除；回调必须先向纯状态机确认，再唤醒等待调用方。

use super::state::sessions;
use super::spawn_cleanup;
use std::sync::mpsc;
use std::time::Duration;
use tauri::{AppHandle, Manager};

pub(super) enum RegistrationOutcome {
    Registered,
    Failed(String),
    Pending,
}

pub(super) fn register(
    app: &AppHandle,
    window_label: &str,
    id: &str,
    script: String,
    budget: Duration,
) -> RegistrationOutcome {
    let Some(window) = app.get_webview_window(window_label) else {
        sessions().registration_failed(id);
        return RegistrationOutcome::Failed(format!("窗口不存在：{window_label}"));
    };
    let (tx, rx) = mpsc::channel::<Result<(), String>>();
    let tx_call = tx.clone();
    let app_cb = app.clone();
    let id_cb = id.to_string();
    let window_cb = window_label.to_string();
    let scheduled = window.with_webview(move |webview| {
        let result = (|| -> Result<(), String> {
            let core = unsafe { webview.controller().CoreWebView2() }
                .map_err(|error| format!("获取 CoreWebView2 失败：{error}"))?;
            let tx_cb = tx.clone();
            let app_for_cb = app_cb.clone();
            let id_for_cb = id_cb.clone();
            let window_for_cb = window_cb.clone();
            let handler = webview2_com::AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(
                Box::new(move |error, script_id| {
                    if error.is_ok() {
                        if sessions().registered(&id_for_cb, &script_id, &window_for_cb) {
                            spawn_cleanup(&app_for_cb, &id_for_cb);
                        }
                        let _ = tx_cb.send(Ok(()));
                    } else {
                        // 明确的原生失败没有注册可移除；即使回调晚于预算也必须结束在途。
                        sessions().registration_failed(&id_for_cb);
                        let _ = tx_cb.send(Err(format!("注册皮肤脚本失败：{error:?}")));
                    }
                    Ok(())
                }),
            );
            let js = webview2_com::CoTaskMemPWSTR::from(script.as_str());
            unsafe {
                core.AddScriptToExecuteOnDocumentCreated(*js.as_ref().as_pcwstr(), &handler)
            }.map_err(|error| format!("注册皮肤脚本失败：{error}"))
        })();
        if let Err(reason) = result {
            sessions().registration_failed(&id_cb);
            let _ = tx_call.send(Err(reason));
        }
    });
    if let Err(error) = scheduled {
        sessions().registration_failed(id);
        return RegistrationOutcome::Failed(format!("调度 WebView2 失败：{error}"));
    }
    match rx.recv_timeout(budget) {
        Ok(Ok(())) => RegistrationOutcome::Registered,
        Ok(Err(reason)) => RegistrationOutcome::Failed(reason),
        Err(_) => RegistrationOutcome::Pending,
    }
}

/// 成功仅代表未来文档的注册已移除，不撤销当前文档已执行的 JS/CSS。
pub(super) fn remove_script(
    app: &AppHandle,
    window_label: &str,
    handler_id: &str,
) -> Result<(), String> {
    let window = app
        .get_webview_window(window_label)
        .ok_or_else(|| format!("窗口不存在：{window_label}"))?;
    let handler_id = handler_id.to_string();
    let (tx, rx) = mpsc::channel::<Result<(), String>>();
    window
        .with_webview(move |webview| {
            let result = (|| -> Result<(), String> {
                let core = unsafe { webview.controller().CoreWebView2() }
                    .map_err(|error| format!("获取 CoreWebView2 失败：{error}"))?;
                let id = webview2_com::CoTaskMemPWSTR::from(handler_id.as_str());
                unsafe { core.RemoveScriptToExecuteOnDocumentCreated(*id.as_ref().as_pcwstr()) }
                    .map_err(|error| format!("移除皮肤脚本失败：{error}"))
            })();
            let _ = tx.send(result);
        })
        .map_err(|error| format!("调度 WebView2 失败：{error}"))?;
    rx.recv_timeout(Duration::from_secs(2))
        .map_err(|_| "等待原生移除超时".to_string())?
}
