//! 沉浸页皮肤的激活与导航门。
//!
//! 核心保存解析快照与授权；这里按快照验证包内资源，并编排原生注入和清理。
//! `state` 记录原生注册在途与句柄，`native` 调度 WebView2，`script` 包装 origin 检查。
//! 200ms 只是激活预算：清理必须等注册失败或句柄移除得到确认后才能放行导航。

mod native;
mod script;
mod state;

use crate::plugins::{files, PluginRegistry};
use lifeboard_core::bridge::{envelope_err, envelope_ok, BridgeError};
use lifeboard_core::services::plugin_page::{self, PageResolution};
use lifeboard_core::services::plugin_skin_auth;
use native::{register, remove_script, RegistrationOutcome};
use script::wrap_script;
use serde_json::{json, Value};
use state::{sessions, Status};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tauri::AppHandle;

const ACTIVATE_BUDGET: Duration = Duration::from_millis(200);
const CLEAR_WAIT: Duration = Duration::from_millis(800);
/// 皮肤脚本默认注入主窗口；独立沉浸窗口通过 `set_for_window` 指定。
pub const MAIN_WINDOW: &str = "main";
static OP: OnceLock<Mutex<()>> = OnceLock::new();

fn op_lock() -> MutexGuard<'static, ()> {
    OP.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

/// 撤销授权、卸载、停用或覆盖安装前结束皮肤会话；失败句柄仍保留供重试。
pub fn retire_all(app: &AppHandle) {
    let _ = clear_session(app, Some(&json!({})));
}

/// 关闭某窗口前只结束该窗口的会话，不影响另一个窗口的皮肤注册。
pub fn retire_window(app: &AppHandle, window: &str) {
    let _guard = op_lock();
    for id in sessions().ids_in_window(window) {
        let _ = cleanup_session(app, &id, Duration::ZERO);
    }
}

/// 窗口已销毁：直接丢弃该窗口的会话记录（脚本已随 WebView2 一起消失）。
pub fn drop_window(window: &str) {
    sessions().drop_window(window);
}

pub fn handles(method: &str) -> bool {
    matches!(method, "surface.skin.set" | "surface.skin.clear")
}

pub fn dispatch(
    app: &AppHandle,
    registry: Option<&PluginRegistry>,
    method: &str,
    params: Option<&Value>,
) -> Value {
    dispatch_for_window(app, MAIN_WINDOW, registry, method, params)
}

/// 指定目标窗口的皮肤分派：独立沉浸窗口用自己的 WebView2 注入，避免落到主窗口。
pub fn dispatch_for_window(
    app: &AppHandle,
    window: &str,
    registry: Option<&PluginRegistry>,
    method: &str,
    params: Option<&Value>,
) -> Value {
    let result = match method {
        "surface.skin.set" => set(app, window, registry, params),
        "surface.skin.clear" => clear_session(app, params),
        _ => Err(BridgeError::method_not_found(method)),
    };
    match result {
        Ok(value) => envelope_ok(value),
        Err(error) => envelope_err(&error),
    }
}

/// 为独立沉浸窗口准备皮肤（不经过桥信封）。
///
/// 返回与 `surface.skin.set` 相同的结果结构，供窗口在导航前判断是否放行。
pub fn prepare_for_window(
    app: &AppHandle,
    window: &str,
    registry: Option<&PluginRegistry>,
    resolution_id: &str,
) -> Value {
    let params = json!({ "resolutionId": resolution_id });
    match set(app, window, registry, Some(&params)) {
        Ok(value) => envelope_ok(value),
        Err(error) => envelope_err(&error),
    }
}

fn resolution_id(params: Option<&Value>) -> String {
    params
        .and_then(|value| value.get("resolutionId"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn authorized(registry: &PluginRegistry, resolution: &PageResolution) -> bool {
    let settings = registry.settings();
    plugin_skin_auth::matches(Some(settings.as_ref()), resolution)
}

fn set(
    app: &AppHandle,
    window: &str,
    registry: Option<&PluginRegistry>,
    params: Option<&Value>,
) -> Result<Value, BridgeError> {
    let id = resolution_id(params);
    if id.is_empty() {
        return Err(BridgeError::new("SKIN_BAD_REQUEST", "缺少 resolutionId"));
    }
    let Some(registry) = registry else {
        return Ok(inactive(false, "插件能力未装配"));
    };
    let Some(resolution) = plugin_page::get(&id) else {
        return Ok(inactive(false, "页面解析已失效，请重新进入"));
    };
    let _operation = op_lock();

    // 无 skin、未授权和重复 set 同样必须先确认所有旧注册已经清理。
    if retire_others(app, &id) {
        return Ok(cleanup_pending("上一个会话的注册尚未确认移除"));
    }
    if let Some(status) = sessions().status(&id) {
        return Ok(status_value(status, "重复的 set"));
    }
    let Some(entry) = registry.find_trusted(&resolution.plugin_id) else {
        return Ok(inactive(true, "插件已不再受信任"));
    };
    let Some(skin) = entry.package.manifest.skin.clone() else {
        return Ok(inactive(true, "插件未声明皮肤"));
    };
    if resolution.skin_declaration_digest.as_deref() != Some(skin.digest.as_str()) {
        return Ok(inactive(true, "皮肤声明已变化，请重新进入"));
    }
    if !authorized(registry, &resolution) {
        return Ok(inactive(true, "未授权在该站点运行皮肤"));
    }

    let archive = files::read_archive(&entry.archive_name)
        .map_err(|error| BridgeError::new("SKIN_PACKAGE", error))?;
    let script = skin.script.as_deref().map(|path| read_asset(&archive, path)).transpose()?;
    let style = skin.style.as_deref().map(|path| read_asset(&archive, path)).transpose()?;
    let wrapped = wrap_script(&id, &resolution.origin, script.as_deref(), style.as_deref());
    if !sessions().insert(&id, window) {
        return Ok(cleanup_pending("会话表已满，请先关闭其他沉浸页"));
    }
    Ok(finish_set(app, &id, register(app, window, &id, wrapped, ACTIVATE_BUDGET)))
}

fn read_asset(
    archive: &std::collections::BTreeMap<String, Vec<u8>>,
    path: &str,
) -> Result<String, BridgeError> {
    let Some(bytes) = archive.get(path) else {
        return Err(BridgeError::new("SKIN_PACKAGE", format!("皮肤资源缺失：{path}")));
    };
    Ok(String::from_utf8_lossy(bytes).into_owned())
}

fn retire_others(app: &AppHandle, keep: &str) -> bool {
    sessions().retire_except(keep).iter().fold(false, |blocked, id| {
        // set 不等待旧注册的激活预算；前端随后 clear 再做有界等待。
        cleanup_session(app, id, Duration::ZERO).is_err() || blocked
    })
}

fn finish_set(app: &AppHandle, id: &str, outcome: RegistrationOutcome) -> Value {
    match outcome {
        RegistrationOutcome::Registered => {
            let status = sessions().status(id).unwrap_or(Status::CleanupPending);
            if status != Status::Active && status != Status::Cleared {
                spawn_cleanup(app, id);
            }
            status_value(status, "注册已完成")
        }
        RegistrationOutcome::Failed(reason) => {
            // 失败已由原生层记录；只有没有在途和残留句柄时才可安全降级。
            inactive(sessions().clean(id), &reason)
        }
        RegistrationOutcome::Pending => {
            sessions().retire(id);
            // 回调也可能刚好在超时边界完成：主动清理一次，不能只依赖晚到分支。
            spawn_cleanup(app, id);
            cleanup_pending("等待原生注册超过 200ms，正在确认清理")
        }
    }
}

/// 调用方持有 OP，防止前台清理和晚到回调各自移除、覆盖彼此的结果。
fn cleanup_session(app: &AppHandle, id: &str, timeout: Duration) -> Result<(), String> {
    sessions().retire(id);
    if let Some(handler) = sessions().wait_for_handler(id, timeout) {
        // 移除必须回到注册时的窗口：独立沉浸窗口的脚本不在主窗口的 WebView2 里
        let window = sessions().window(id).unwrap_or_else(|| MAIN_WINDOW.to_string());
        let result = remove_script(app, &window, &handler);
        sessions().removed(id, &handler, result.is_ok());
        result?;
    }
    if sessions().clean(id) {
        Ok(())
    } else {
        Err("注册尚未完成，无法确认移除".to_string())
    }
}

/// 回调只记账和派发；真正移除在独立线程取得 OP 后执行，不阻塞 WebView2 UI 线程。
fn spawn_cleanup(app: &AppHandle, id: &str) {
    let app = app.clone();
    let id = id.to_string();
    let _ = std::thread::Builder::new()
        .name("lifeboard-skin-cleanup".to_string())
        .spawn(move || {
            let _operation = op_lock();
            let _ = cleanup_session(&app, &id, Duration::ZERO);
        });
}

fn clear_session(app: &AppHandle, params: Option<&Value>) -> Result<Value, BridgeError> {
    let id = resolution_id(params);
    let _operation = op_lock();
    let mut failures = Vec::new();
    // 同时确认此前退休的会话。若 set 因旧注册在途而未创建新 id，清理新 id
    // 不能将「没找到目标」误当成所有旧注册已经安全移除。
    for target in sessions().clear_targets(&id) {
        if let Err(reason) = cleanup_session(app, &target, CLEAR_WAIT) {
            failures.push(reason);
        }
    }
    if failures.is_empty() {
        Ok(json!({ "cleared": true, "safeToNavigate": true }))
    } else {
        Ok(json!({
            "cleared": false,
            "safeToNavigate": false,
            "reason": failures.join("；"),
        }))
    }
}

fn active() -> Value {
    json!({ "state": "active", "safeToNavigate": true })
}

fn inactive(safe: bool, reason: &str) -> Value {
    json!({ "state": "inactive", "safeToNavigate": safe, "reason": reason })
}

fn cleanup_pending(reason: &str) -> Value {
    json!({ "state": "cleanup-pending", "safeToNavigate": false, "reason": reason })
}

fn status_value(status: Status, reason: &str) -> Value {
    match status {
        Status::Active => active(),
        Status::Registering | Status::CleanupPending => cleanup_pending(reason),
        Status::Failed => inactive(false, reason),
        Status::Cleared => inactive(true, reason),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 原生未确认清理和移除失败都不能放行导航() {
        for status in [Status::Registering, Status::CleanupPending, Status::Failed] {
            assert_eq!(status_value(status, "") ["safeToNavigate"], false);
        }
        assert_eq!(status_value(Status::Active, "") ["state"], "active");
        assert_eq!(status_value(Status::Cleared, "") ["safeToNavigate"], true);
    }
}
