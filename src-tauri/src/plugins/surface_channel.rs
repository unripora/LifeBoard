//! 沉浸页通道的桌面实现（实现核心 `SurfaceChannel`）。
//!
//! - `cookie_of`：用 WebView2 的 CookieManager 取该源的 Cookie 头，
//!   供 `ctx.auth.ensureSession` 把登录态搬进插件自己的 HTTP 会话；
//! - `fetch_json`：在沉浸页 WebView 内以同源 `fetch` 取 JSON，
//!   复用网页自身的登录态与浏览器指纹，结果按 `{"ok":...,"data":...}` 信封返回。
//!
//! 两者都必须回到 WebView2 的 UI 线程执行：这里沿用 [`crate::plugins::skin::native`]
//! 已验证的 `with_webview` + 回调 + `mpsc` 范式，调用方在插件线程上等结果。

#![cfg(windows)]

use lifeboard_core::plugins::ctx::SurfaceChannel;
use serde_json::Value;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    mpsc,
};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use webview2_com::{
    string_from_pcwstr, CoTaskMemPWSTR, ExecuteScriptCompletedHandler, GetCookiesCompletedHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2_13, ICoreWebView2CookieManager, ICoreWebView2Profile5,
    },
};
use windows::core::{Interface, PCWSTR, PWSTR};

/// 沉浸窗口固定 label：同一时刻只允许一个（与 Android `singleTask` 对齐）。
const SURFACE_LABEL: &str = "surface";
/// 等原生回调的上限：页面取数要比皮肤注册宽松得多，仍小于插件运行时预算。
const FETCH_BUDGET: Duration = Duration::from_millis(20_000);
const COOKIE_BUDGET: Duration = Duration::from_millis(5_000);
static NEXT_FETCH_ID: AtomicU64 = AtomicU64::new(1);

pub struct DesktopSurfaceChannel {
    app: AppHandle,
}

impl DesktopSurfaceChannel {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }

    /// WebView2 的 `ExecuteScript` 回传的是「JS 结果的 JSON 文本」。
    ///
    /// 脚本以字符串返回信封，所以这里还要再解一层：`"{\"ok\":true}"` → `{"ok":true}`。
    fn unwrap_script_result(raw: &str) -> String {
        let text = raw.trim();
        if let Ok(Value::String(inner)) = serde_json::from_str::<Value>(text) {
            return inner;
        }
        text.to_string()
    }

    /// 在沉浸页 UI 线程上执行 `body`，并在当前线程等待结果。
    ///
    /// `body` 拿到 `CoreWebView2` 后发起原生调用，回调里向 `tx` 投递结果。
    fn with_surface<T, F>(&self, budget: Duration, body: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(&ICoreWebView2, mpsc::Sender<Result<T, String>>) -> Result<(), String>
            + Send
            + 'static,
    {
        let Some(window) = self.app.get_webview_window(SURFACE_LABEL) else {
            return Err("沉浸页未打开：请先在插件网页里登录".to_string());
        };
        let (tx, rx) = mpsc::channel::<Result<T, String>>();
        let tx_call = tx.clone();
        window
            .with_webview(move |webview| {
                let result = (|| -> Result<(), String> {
                    let core = unsafe { webview.controller().CoreWebView2() }
                        .map_err(|error| format!("获取 CoreWebView2 失败：{error}"))?;
                    body(&core, tx.clone())
                })();
                if let Err(reason) = result {
                    let _ = tx_call.send(Err(reason));
                }
            })
            .map_err(|error| format!("调度沉浸页 WebView2 失败：{error}"))?;
        rx.recv_timeout(budget)
            .map_err(|_| "等待沉浸页响应超时".to_string())?
    }

    /// 在沉浸页执行一段脚本，返回解包后的结果文本。
    fn exec_script(&self, script: String, plugin: &str, session: u64, deadline: std::time::Instant) -> Result<String, String> {
        let budget = deadline.saturating_duration_since(std::time::Instant::now());
        if budget.is_zero() { return Err("等待沉浸页取数超时".into()); }
        let owner = plugin.to_owned();
        let result = self.with_surface(budget, move |core, tx| {
            if crate::surface_window::fetch_session(&owner) != Some(session) || std::time::Instant::now() >= deadline {
                return Err("沉浸页已切换或取数超时".into());
            }
            let handler = ExecuteScriptCompletedHandler::create(Box::new(move |error, result| {
                if error.is_err() {
                    let _ = tx.send(Err(format!("执行页面脚本失败：{error:?}")));
                    return Ok(());
                }
                let _ = tx.send(Ok(Self::unwrap_script_result(&result.to_string())));
                Ok(())
            }));
            let js = CoTaskMemPWSTR::from(script.as_str());
            unsafe { core.ExecuteScript(*js.as_ref().as_pcwstr(), &handler) }
                .map_err(|error| format!("执行页面脚本失败：{error}"))
        })?;
        if crate::surface_window::fetch_session(plugin) != Some(session) {
            return Err("沉浸页已切换".into());
        }
        Ok(result)
    }
}

impl SurfaceChannel for DesktopSurfaceChannel {
    fn fetch_json(
        &self,
        plugin_id: &str,
        url: &str,
        _allowlist: &[String],
    ) -> Result<String, String> {
        let session = crate::surface_window::fetch_session(plugin_id).ok_or("当前插件的沉浸页未打开")?;
        let deadline = std::time::Instant::now() + FETCH_BUDGET;
        let id = NEXT_FETCH_ID.fetch_add(1, Ordering::Relaxed);
        let quoted = serde_json::to_string(url).map_err(|error| error.to_string())?;
        // WebView2 的 ExecuteScript 不会等待 Promise resolve（脚本返回的是 async 函数，
        // 宿主收到的是 null），因此不能把结果从返回值带出来。改成两段式：
        // 先发起请求把状态挂在页面全局，再轮询该全局，等价于 Android 的回调模型。
        let run = |args: &str| self.exec_script(
            format!("{}(\"{id}\"{args})", include_str!("surface_fetch.js")), plugin_id, session, deadline,
        );
        if run(&format!(",{quoted},{}", FETCH_BUDGET.as_millis()))? != "started" {
            return Err("沉浸页取数启动失败".into());
        }

        // 每个请求使用唯一槽位，允许同页并发；无论完成、超时或 WebView 错误都清理槽位。
            loop {
                if std::time::Instant::now() >= deadline {
                    return Err("等待沉浸页取数超时".to_string());
                }
                std::thread::sleep(Duration::from_millis(200));
                let raw = run("")?;
                let Ok(state) = serde_json::from_str::<Value>(&raw) else {
                    return Err("沉浸页取数返回异常".into());
                };
                match state.get("state").and_then(Value::as_str) {
                    Some("ok") => {
                        let data = state.get("data").cloned().unwrap_or(Value::Null);
                        return Ok(serde_json::json!({ "ok": true, "data": data }).to_string());
                    }
                    Some("error") => {
                        let message = state
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("页面取数失败");
                        return Ok(serde_json::json!({ "ok": false, "error": message }).to_string());
                    }
                    Some("pending") => continue,
                    _ => return Err("沉浸页已重载或取数已过期".into()),
                }
            }
    }

    fn cookie_of(&self, origin: &str) -> Result<Option<String>, String> {
        let origin = origin.to_string();
        self.with_surface(COOKIE_BUDGET, move |core, tx| {
            // CookieManager 挂在 profile 上，只有 ICoreWebView2_13 之后可直接拿到。
            let manager: ICoreWebView2CookieManager = unsafe {
                let Ok(view) = core.cast::<ICoreWebView2_13>() else {
                    return Err("当前 WebView2 版本过低，无法读取 Cookie".to_string());
                };
                let profile = view
                    .Profile()
                    .map_err(|error| format!("获取 WebView2 Profile 失败：{error}"))?;
                // CookieManager 在 Profile5 之后才提供（WebView2 Runtime 118+）。
                profile
                    .cast::<ICoreWebView2Profile5>()
                    .map_err(|_| "当前 WebView2 版本过低，无法读取 Cookie".to_string())?
                    .CookieManager()
                    .map_err(|error| format!("获取 CookieManager 失败：{error}"))?
            };
            let handler = GetCookiesCompletedHandler::create(Box::new(move |error, list| {
                if error.is_err() {
                    let _ = tx.send(Err(format!("读取 Cookie 失败：{error:?}")));
                    return Ok(());
                }
                let mut pairs: Vec<String> = Vec::new();
                if let Some(list) = list {
                    let mut count = 0u32;
                    unsafe {
                        let _ = list.Count(&mut count);
                    }
                    for index in 0..count {
                        let Ok(cookie) = (unsafe { list.GetValueAtIndex(index) }) else {
                            continue;
                        };
                        let (mut name, mut value) = (PWSTR::null(), PWSTR::null());
                        unsafe {
                            let _ = cookie.Name(&mut name);
                            let _ = cookie.Value(&mut value);
                        }
                        let name = string_from_pcwstr(&PCWSTR(name.as_ptr()));
                        let value = string_from_pcwstr(&PCWSTR(value.as_ptr()));
                        pairs.push(format!("{name}={value}"));
                    }
                }
                let header = if pairs.is_empty() {
                    String::new()
                } else {
                    pairs.join("; ")
                };
                let _ = tx.send(Ok(header));
                Ok(())
            }));
            let uri = CoTaskMemPWSTR::from(origin.as_str());
            unsafe { manager.GetCookies(*uri.as_ref().as_pcwstr(), &handler) }
                .map_err(|error| format!("请求 Cookie 失败：{error}"))
        })
        .map(|header| {
            if header.trim().is_empty() {
                None
            } else {
                Some(header)
            }
        })
    }
}
