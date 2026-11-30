//! 核心 → 壳的原生能力路由（Phase 3.4）。
//!
//! 只有核心子进程能发起（走 stdout 的 `host_request`）；前端页面无法直接触达。
//! 每个请求在独立任务里处理，绝不阻塞核心 stdout 的读线程。

use serde_json::{json, Value};
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, FilePath};

/// 处理一条 `host_request`，返回可直接写回核心 stdin 的 response 信封
pub async fn handle(app: &AppHandle, message: &Value) -> Value {
    let id = message.get("id").cloned().unwrap_or(Value::Null);
    let method = message
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let params = message.get("params").cloned().unwrap_or(Value::Null);

    let outcome: Result<Value, (String, String)> = match method {
        "shell.notify" => notify(&params),
        "shell.notify.cancel" => cancel(&params),
        "shell.notify.permitted" => Ok(Value::Bool(true)),
        "shell.notify.openSettings" => Ok(Value::Null),
        "shell.file.pick" => pick_file(app).await,
        "shell.file.saveDialog" => save_dialog(app, &params).await,
        other => Err((
            "METHOD_NOT_ALLOWED".to_string(),
            format!("未知原生能力：{other}"),
        )),
    };

    match outcome {
        Ok(result) => json!({
            "v": 1, "type": "response", "id": id, "ok": true, "result": result,
        }),
        Err((code, message)) => json!({
            "v": 1, "type": "response", "id": id, "ok": false,
            "error": { "code": code, "message": message },
        }),
    }
}

fn notify(params: &Value) -> Result<Value, (String, String)> {
    let title = params
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("LifeBoard");
    let body = params.get("body").and_then(Value::as_str).unwrap_or_default();
    let important = params
        .get("important")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    notify_rust::Notification::new()
        .appname("LifeBoard")
        .summary(title)
        .body(body)
        .show()
        .map_err(|error| ("IO_ERROR".to_string(), error.to_string()))?;

    // 如实按「是否重要」映射送达程度；最终以已安装 MSI 的通知门槛为准
    Ok(json!({ "level": if important { "STRONG" } else { "WEAK" } }))
}

fn cancel(_params: &Value) -> Result<Value, (String, String)> {
    // notify-rust 在 Windows 上不提供按 id 撤销；记录差距，不假装成功
    eprintln!("[shell] shell.notify.cancel 在 Windows 暂不可用（notify-rust 能力缺口）");
    Ok(Value::Null)
}

async fn pick_file(app: &AppHandle) -> Result<Value, (String, String)> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter("LifeBoard 插件包", &["jsplugin"])
        .pick_file(move |path| {
            let _ = tx.send(path);
        });

    match rx.await {
        Ok(Some(path)) => Ok(file_info(&path)),
        Ok(None) => Ok(Value::Null),
        Err(_) => Err(("IO_ERROR".to_string(), "文件对话框异常关闭".to_string())),
    }
}

async fn save_dialog(app: &AppHandle, params: &Value) -> Result<Value, (String, String)> {
    let file_name = params
        .get("fileName")
        .and_then(Value::as_str)
        .unwrap_or("LifeBoard.log")
        .to_string();

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(&file_name)
        .save_file(move |path| {
            let _ = tx.send(path);
        });

    match rx.await {
        Ok(Some(path)) => match path.as_path() {
            Some(target) => Ok(json!({ "path": target.to_string_lossy() })),
            None => Err(("IO_ERROR".to_string(), "保存路径不可用".to_string())),
        },
        Ok(None) => Ok(Value::Null),
        Err(_) => Err(("IO_ERROR".to_string(), "保存对话框异常关闭".to_string())),
    }
}

fn file_info(path: &FilePath) -> Value {
    match path.as_path() {
        Some(target) => {
            let uri = target.to_string_lossy().to_string();
            let display_name = target
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default();
            let size = std::fs::metadata(target).map(|meta| meta.len()).unwrap_or(0);
            json!({ "uri": uri, "displayName": display_name, "sizeBytes": size })
        }
        None => Value::Null,
    }
}
