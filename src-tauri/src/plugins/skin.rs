//! 沉浸页皮肤（skin）的原生注入与清理（M3）。
//!
//! 核心只保存解析快照与声明摘要，不拥有 WebView；真正的 document-start 注册在桌面壳。
//! 这里的职责：
//!
//! - `surface.skin.set`：按 `resolutionId` 取快照，校验包仍在、摘要/授权匹配，
//!   读取包内 `surface/` 资源，包一层「严格 origin 自检 + JSON 内嵌源码」的包装脚本，
//!   交给 WebView2 `AddScriptToExecuteOnDocumentCreatedAsync` 注册；
//! - `surface.skin.clear`：使会话失效并移除注册，晚到的注册完成后立刻移除。
//!
//! **200ms 是激活等待预算，不是取消成功保证**：超时返回 `cleanup-pending`，
//! 前端随后调用幂等 `clear`；只有 clear 确认 `safeToNavigate` 才能挂目标页面。
//!
//! 同一时刻只允许一个 Surface 会话；新会话必须先清旧注册，未完成时返回
//! `cleanup-pending`，不会同时注册两份脚本。

use crate::plugins::{files, PluginRegistry};
use lifeboard_core::bridge::{envelope_err, envelope_ok, BridgeError};
use lifeboard_core::services::plugin_page::{self, PageResolution};
use lifeboard_core::services::plugin_skin_auth;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::mpsc;
use std::sync::{Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// 原生激活等待预算（与方案一致）。
const ACTIVATE_BUDGET: Duration = Duration::from_millis(200);
/// clear 等待晚到注册/移除的上限；用户关闭 UI 不依赖它。
const CLEAR_WAIT: Duration = Duration::from_millis(800);
/// 超时后的后台清理线程最多等待多久。
const LATE_CLEANUP_WAIT: Duration = Duration::from_secs(2);
/// 保留的会话条数（已清理的旧条目按插入顺序淘汰）。
const MAX_SESSIONS: usize = 8;

/// 撤销授权、卸载、停用或覆盖安装前，立即结束全部皮肤会话。
///
/// 复用 `clear` 的失效与移除逻辑（含晚到注册的处理）；调用方只关心
/// 「不再有注册能在后续导航中执行」，不等待具体返回值。
pub fn retire_all(app: &AppHandle) {
    let _ = clear(app, None, Some(&json!({})));
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Status {
    /// 已发起注册，等待 WebView2 回调。
    Registering,
    /// 注册完成且当前有效。
    Active,
    /// 激活等待超时，前端需要 clear。
    CleanupPending,
    /// 已失效/已清理。
    Cleared,
    /// 清理失败（原生移除报错）。
    Failed,
}

#[derive(Debug)]
struct Session {
    status: Status,
    handler_id: Option<String>,
    /// 失效后即使晚到完成也不要复活。
    retired: bool,
}

impl Session {
    fn new() -> Self {
        Self {
            status: Status::Registering,
            handler_id: None,
            retired: false,
        }
    }
}

#[derive(Default)]
struct State {
    sessions: HashMap<String, Session>,
    order: Vec<String>,
}

static STATE: OnceLock<(Mutex<State>, Condvar)> = OnceLock::new();
static OP: OnceLock<Mutex<()>> = OnceLock::new();

fn state() -> &'static (Mutex<State>, Condvar) {
    STATE.get_or_init(|| (Mutex::new(State::default()), Condvar::new()))
}

fn op_lock() -> MutexGuard<'static, ()> {
    OP.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

fn lock_state() -> MutexGuard<'static, State> {
    state()
        .0
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

fn notify() {
    state().1.notify_all();
}

/// 桌面壳接管的原生方法：其余 `surface.skin.auth.*` 由核心读写设置。
pub fn handles(method: &str) -> bool {
    matches!(method, "surface.skin.set" | "surface.skin.clear")
}

/// 桥分流入口；返回与其他核心方法一致的 `{ok,result|error}` 信封。
pub fn dispatch(
    app: &AppHandle,
    registry: Option<&PluginRegistry>,
    method: &str,
    params: Option<&Value>,
) -> Value {
    let result = match method {
        "surface.skin.set" => set(app, registry, params),
        "surface.skin.clear" => clear(app, registry, params),
        _ => Err(BridgeError::method_not_found(method)),
    };
    match result {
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

/// 授权记录与当前快照完全匹配才放行（记录格式由核心统一定义）。
fn authorized(registry: &PluginRegistry, resolution: &PageResolution) -> bool {
    let settings = registry.settings();
    plugin_skin_auth::matches(Some(settings.as_ref()), resolution)
}

fn set(
    app: &AppHandle,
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

    // 先清理其他会话：即便本次不注入（无 skin/未授权），导航门也要求旧注册已清理。
    let blocked = retire_others(app, &id)?;
    if blocked {
        return Ok(cleanup_pending("上一个会话的注册尚未确认移除"));
    }

    // 重复 set 幂等：同一解析请求直接返回当前状态。
    if let Some((status, _)) = session_status(&id) {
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
    let script = skin
        .script
        .as_deref()
        .map(|path| read_asset(&archive, path))
        .transpose()?;
    let style = skin
        .style
        .as_deref()
        .map(|path| read_asset(&archive, path))
        .transpose()?;
    let wrapped = wrap_script(&id, &resolution.origin, script.as_deref(), style.as_deref());

    if !insert_registering(&id) {
        return Ok(cleanup_pending("会话表已满，请先关闭其他沉浸页"));
    }
    let outcome = register(app, &id, wrapped, ACTIVATE_BUDGET);
    Ok(finish_set(app, &id, outcome))
}

fn read_asset(
    archive: &std::collections::BTreeMap<String, Vec<u8>>,
    path: &str,
) -> Result<String, BridgeError> {
    let Some(bytes) = archive.get(path) else {
        return Err(BridgeError::new(
            "SKIN_PACKAGE",
            format!("皮肤资源缺失：{path}"),
        ));
    };
    Ok(String::from_utf8_lossy(bytes).into_owned())
}

/// 登记一个等待注册的会话；表满时淘汰最旧的已清理条目。
fn insert_registering(id: &str) -> bool {
    let mut guard = lock_state();
    if guard.sessions.len() >= MAX_SESSIONS {
        let removable = guard
            .order
            .iter()
            .find(|key| {
                guard
                    .sessions
                    .get(*key)
                    .map(|session| matches!(session.status, Status::Cleared | Status::Failed))
                    .unwrap_or(true)
            })
            .cloned();
        if let Some(key) = removable {
            guard.sessions.remove(&key);
            guard.order.retain(|item| item != &key);
        } else {
            return false;
        }
    }
    guard.sessions.insert(id.to_string(), Session::new());
    guard.order.push(id.to_string());
    true
}

/// 让除 `keep` 外的所有会话失效并移除；返回是否仍有未确认的注册。
fn retire_others(app: &AppHandle, keep: &str) -> Result<bool, BridgeError> {
    let mut removals = Vec::new();
    let mut pending = false;
    {
        let mut guard = lock_state();
        let keys: Vec<String> = guard
            .sessions
            .keys()
            .filter(|key| key.as_str() != keep)
            .cloned()
            .collect();
        for key in keys {
            let Some(session) = guard.sessions.get_mut(&key) else {
                continue;
            };
            session.retired = true;
            if session.status == Status::Registering {
                pending = true;
            }
            if let Some(handler) = session.handler_id.take() {
                removals.push((key.clone(), handler));
            }
            session.status = Status::Cleared;
        }
    }
    for (key, handler) in removals {
        if remove_script(app, &handler).is_err() {
            mark_failed(&key);
        }
    }
    Ok(pending)
}

fn finish_set(app: &AppHandle, id: &str, outcome: Result<String, String>) -> Value {
    match outcome {
        Ok(handler) => {
            let mut guard = lock_state();
            let retired = guard
                .sessions
                .get(id)
                .map(|session| session.retired)
                .unwrap_or(true);
            if let Some(session) = guard.sessions.get_mut(id) {
                session.handler_id = Some(handler.clone());
                session.status = if retired { Status::Cleared } else { Status::Active };
            }
            drop(guard);
            notify();
            if retired {
                // 已被新流程取代：完成即移除，绝不复活。
                let _ = remove_script(app, &handler);
                return cleanup_pending("注册晚到，已移除");
            }
            active()
        }
        Err(reason) => {
            if let Some(session) = lock_state().sessions.get_mut(id) {
                session.status = Status::CleanupPending;
            }
            notify();
            // 超时后仍有晚到注册：后台等待并移除，避免脏注册残留。
            let app = app.clone();
            let id = id.to_string();
            let _ = std::thread::Builder::new()
                .name("lifeboard-skin-cleanup".to_string())
                .spawn(move || late_cleanup(app, id));
            cleanup_pending(&reason)
        }
    }
}

fn late_cleanup(app: AppHandle, id: String) {
    let deadline = Instant::now() + LATE_CLEANUP_WAIT;
    let handler = {
        let (guard, cvar) = state();
        let mut guard = guard.lock().unwrap_or_else(|error| error.into_inner());
        loop {
            if let Some(session) = guard.sessions.get(&id) {
                if let Some(handler) = session.handler_id.clone() {
                    break Some(handler);
                }
                if !matches!(session.status, Status::Registering | Status::CleanupPending) {
                    break None;
                }
            } else {
                break None;
            }
            let now = Instant::now();
            if now >= deadline {
                break None;
            }
            let (next, _) = cvar
                .wait_timeout(guard, deadline - now)
                .unwrap_or_else(|error| error.into_inner());
            guard = next;
        }
    };
    if let Some(handler) = handler {
        let _ = remove_script(&app, &handler);
        let mut guard = lock_state();
        if let Some(session) = guard.sessions.get_mut(&id) {
            session.status = Status::Cleared;
            session.handler_id = None;
        }
        notify();
    }
}

fn clear(
    app: &AppHandle,
    registry: Option<&PluginRegistry>,
    params: Option<&Value>,
) -> Result<Value, BridgeError> {
    let _ = registry;
    let id = resolution_id(params);
    let _operation = op_lock();
    let targets: Vec<String> = {
        let guard = lock_state();
        if id.is_empty() {
            guard.sessions.keys().cloned().collect()
        } else if guard.sessions.contains_key(&id) {
            vec![id.clone()]
        } else {
            // 不认识/已淘汰的会话：清理是幂等的。
            return Ok(json!({ "cleared": true, "safeToNavigate": true }));
        }
    };

    let mut failures = Vec::new();
    for target in &targets {
        {
            let mut guard = lock_state();
            if let Some(session) = guard.sessions.get_mut(target) {
                session.retired = true;
                session.status = Status::CleanupPending;
            }
        }
        // 等待晚到的注册回调，拿到 handler 后移除。
        let handler = wait_for_handler(target, CLEAR_WAIT);
        match handler {
            Some(handler) => {
                if let Err(reason) = remove_script(app, &handler) {
                    failures.push(reason);
                    mark_failed(target);
                    continue;
                }
            }
            None => {
                // 仍在注册且超过等待上限：保持 cleanup-pending，不宣称安全。
                let still_pending = lock_state()
                    .sessions
                    .get(target)
                    .map(|session| session.status == Status::Registering)
                    .unwrap_or(false);
                if still_pending {
                    failures.push("注册尚未完成，无法确认移除".to_string());
                    continue;
                }
            }
        }
        {
            let mut guard = lock_state();
            if let Some(session) = guard.sessions.get_mut(target) {
                session.status = Status::Cleared;
                session.handler_id = None;
            }
        }
        notify();
    }

    if failures.is_empty() {
        Ok(json!({ "cleared": true, "safeToNavigate": true }))
    } else {
        Ok(json!({
            "cleared": false,
            "safeToNavigate": false,
            "reason": failures.join("；")
        }))
    }
}

/// 等到会话拿到 handler（注册完成）或不再是 Registering。
fn wait_for_handler(id: &str, timeout: Duration) -> Option<String> {
    let (guard, cvar) = state();
    let mut guard = guard.lock().unwrap_or_else(|error| error.into_inner());
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(session) = guard.sessions.get(id) {
            if let Some(handler) = session.handler_id.clone() {
                return Some(handler);
            }
            if session.status != Status::Registering {
                return None;
            }
        } else {
            return None;
        }
        let now = Instant::now();
        if now >= deadline {
            return None;
        }
        let (next, _) = cvar
            .wait_timeout(guard, deadline - now)
            .unwrap_or_else(|error| error.into_inner());
        guard = next;
    }
}

fn session_status(id: &str) -> Option<(Status, Option<String>)> {
    lock_state()
        .sessions
        .get(id)
        .map(|session| (session.status, session.handler_id.clone()))
}

fn mark_failed(id: &str) {
    if let Some(session) = lock_state().sessions.get_mut(id) {
        session.status = Status::Failed;
    }
    notify();
}

/// 把（可能晚到的）注册句柄记入会话；返回**是否应立即移除**。
///
/// 关键点：`register` 超时后返回值已丢失，如果不在这里记账，晚到完成的注册
/// 就永远拿不到 handler，既无法移除、也会让会话卡在 cleanup-pending（V14）。
fn accept_handler(id: &str, handler: &str) -> bool {
    let mut remove = false;
    {
        let mut guard = lock_state();
        match guard.sessions.get_mut(id) {
            Some(session) => {
                session.handler_id = Some(handler.to_string());
                if session.retired
                    || matches!(
                        session.status,
                        Status::Cleared | Status::Failed | Status::CleanupPending
                    )
                {
                    remove = true;
                }
            }
            // 会话已被淘汰：注册无主，必须移除，绝不让它继续生效。
            None => remove = true,
        }
    }
    notify();
    remove
}

/// 异步移除「无主/晚到」注册并结束会话；不阻塞 WebView2 回调线程。
fn remove_async(app: &AppHandle, id: &str, handler: &str) {
    let app = app.clone();
    let id = id.to_string();
    let handler = handler.to_string();
    let _ = std::thread::Builder::new()
        .name("lifeboard-skin-late-remove".to_string())
        .spawn(move || {
            let _ = remove_script(&app, &handler);
            mark_cleared(&id);
        });
}

fn mark_cleared(id: &str) {
    {
        let mut guard = lock_state();
        if let Some(session) = guard.sessions.get_mut(id) {
            session.status = Status::Cleared;
            session.handler_id = None;
        }
    }
    notify();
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
        Status::Cleared | Status::Failed => inactive(true, reason),
    }
}

/// 组装包装脚本。
///
/// 插件源码以 JSON 字符串内嵌，`eval` 只在前置 origin 检查通过后执行：
/// 源码里的引号/反斜杠被转义，不可能通过拼接语法跳出前置判断。
fn wrap_script(
    id: &str,
    origin: &str,
    script: Option<&str>,
    style: Option<&str>,
) -> String {
    let origin = serde_json::to_string(origin).unwrap_or_else(|_| "\"\"".to_string());
    let script = script
        .map(|text| serde_json::to_string(text).unwrap_or_else(|_| "null".to_string()))
        .unwrap_or_else(|| "null".to_string());
    let style = style
        .map(|text| serde_json::to_string(text).unwrap_or_else(|_| "null".to_string()))
        .unwrap_or_else(|| "null".to_string());
    let mark = serde_json::to_string(&format!("__lb_skin_{id}")).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r#"(() => {{
  "use strict";
  try {{
    const expected = {origin};
    const hostOrigins = ["https://appassets.lifeboard.local", "http://tauri.localhost", "https://tauri.localhost"];
    const current = String((window.location && window.location.origin) || "");
    if (current !== expected) return;
    if (hostOrigins.indexOf(current) >= 0) return;
    const mark = {mark};
    if (window[mark]) return;
    window[mark] = true;
    const styleText = {style};
    if (styleText !== null) {{
      const applyStyle = () => {{
        try {{
          if (document.getElementById("lb-skin-style")) return;
          const el = document.createElement("style");
          el.id = "lb-skin-style";
          el.textContent = styleText;
          (document.head || document.documentElement || document.body).appendChild(el);
        }} catch (error) {{ console.error("[lifeboard] skin style", error); }}
      }};
      if (document.head || document.documentElement) applyStyle();
      else document.addEventListener("DOMContentLoaded", applyStyle, {{ once: true }});
    }}
    const code = {script};
    if (code !== null && code !== "") (0, eval)(code);
  }} catch (error) {{ console.error("[lifeboard] skin", error); }}
}})();"#
    )
}

/// 在 WebView2 上注册 document-start 脚本，最多等待 `budget`。
///
/// 超时只代表「没等到回调」，**注册本身仍可能稍后完成**；完成回调会把 handler
/// 记进会话（[accept_handler]），必要时立即移除，避免脏注册残留。
fn register(
    app: &AppHandle,
    id: &str,
    script: String,
    budget: Duration,
) -> Result<String, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    let tx_call = tx.clone();
    let app_cb = app.clone();
    let id_cb = id.to_string();
    let tx_handler = tx.clone();
    window
        .with_webview(move |webview| {
            let result = (|| -> Result<(), String> {
                let core = unsafe { webview.controller().CoreWebView2() }
                    .map_err(|error| format!("获取 CoreWebView2 失败：{error}"))?;
                let tx_cb = tx_handler.clone();
                let app_for_cb = app_cb.clone();
                let id_for_cb = id_cb.clone();
                let handler = webview2_com::AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(
                    Box::new(move |error, script_id| {
                        if error.is_ok() {
                            if accept_handler(&id_for_cb, &script_id) {
                                remove_async(&app_for_cb, &id_for_cb, &script_id);
                            }
                            let _ = tx_cb.send(Ok(script_id));
                        } else {
                            let _ = tx_cb.send(Err(format!("注册皮肤脚本失败：{error:?}")));
                        }
                        Ok(())
                    }),
                );
                let js = webview2_com::CoTaskMemPWSTR::from(script.as_str());
                unsafe {
                    core.AddScriptToExecuteOnDocumentCreated(*js.as_ref().as_pcwstr(), &handler)
                }
                .map_err(|error| format!("注册皮肤脚本失败：{error}"))
            })();
            // 发起调用就失败时立即回传，避免白等超时。
            if let Err(reason) = result {
                let _ = tx_call.send(Err(reason));
            }
        })
        .map_err(|error| format!("调度 WebView2 失败：{error}"))?;
    match rx.recv_timeout(budget) {
        Ok(Ok(id)) => Ok(id),
        Ok(Err(reason)) => Err(reason),
        Err(_) => Err("等待原生注册超过 200ms".to_string()),
    }
}

/// 移除 document-start 注册（幂等；移除不会撤销已执行的 JS/CSS）。
fn remove_script(app: &AppHandle, handler_id: &str) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 包装脚本内嵌源码不能逃逸前置检查() {
        let source = "})(); alert(1); (() => {";
        let wrapped = wrap_script("page-1", "http://127.0.0.1:17402", Some(source), Some("body{color:red}"));
        assert!(wrapped.contains("current !== expected"));
        // 源码只以 JSON 字符串形式出现一次，且 quote 已转义；
        // 它不可能在 origin 自检之前被执行（唯一执行点是 (0, eval)(code)）。
        let encoded = serde_json::to_string(source).unwrap();
        assert!(wrapped.contains(&format!("const code = {encoded};")));
        assert_eq!(wrapped.matches(source).count(), 1);
    }

    #[test]
    fn 无样式时返回安全占位() {
        let wrapped = wrap_script("page-2", "http://127.0.0.1:1", None, None);
        assert!(wrapped.contains("const styleText = null"));
        assert!(!wrapped.contains("eval(null"));
    }

    #[test]
    fn 会话状态映射为前端契约() {
        assert_eq!(status_value(Status::Active, "")["state"], "active");
        assert_eq!(
            status_value(Status::CleanupPending, "")["safeToNavigate"],
            false
        );
        assert_eq!(status_value(Status::Cleared, "")["state"], "inactive");
    }

    /// 200ms 超时后注册才完成：handler 必须被记住并要求立即移除。
    ///
    /// 这是 V14 的核心：超时返回值里没有 handler，若不在这里记账，
    /// 晚到注册既无法移除，也会让会话卡在 cleanup-pending。
    #[test]
    fn 超出激活预算的晚到注册必须记住并移除() {
        let id = "test-late-after-timeout";
        assert!(insert_registering(id));
        {
            let mut guard = lock_state();
            guard.sessions.get_mut(id).unwrap().status = Status::CleanupPending;
        }
        assert!(accept_handler(id, "handler-late"));
        assert_eq!(
            session_status(id).map(|(status, _)| status),
            Some(Status::CleanupPending)
        );
        mark_cleared(id);
        assert_eq!(
            session_status(id).map(|(status, _)| status),
            Some(Status::Cleared)
        );
    }

    #[test]
    fn 已失效会话的晚到注册要求立即移除() {
        let id = "test-late-retired";
        assert!(insert_registering(id));
        {
            let mut guard = lock_state();
            let session = guard.sessions.get_mut(id).unwrap();
            session.retired = true;
            session.status = Status::Cleared;
        }
        assert!(accept_handler(id, "handler-retired"));
    }

    #[test]
    fn 无主注册要求立即移除() {
        assert!(accept_handler("test-ghost-session", "handler-ghost"));
    }

    #[test]
    fn 预算内的正常注册不触发移除() {
        let id = "test-normal-register";
        assert!(insert_registering(id));
        assert!(!accept_handler(id, "handler-normal"));
        assert_eq!(
            session_status(id).map(|(status, _)| status),
            Some(Status::Registering)
        );
    }
}
