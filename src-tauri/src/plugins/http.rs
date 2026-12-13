//! `ctx.http.*` 的桌面实现（实现核心 `AsyncHost`）。
//!
//! 核心的 `PluginRuntime::call` 在拿到 `<pending>` 后会立即 `pump`，
//! 因此这里**同步完成请求**再把结果排进队列，避免 Promise 永远悬着。
//!
//! 注意：Kotlin 的 `JsHttpBridge` 对 `ctx.http.*` **不做域名白名单**校验，
//! 白名单只作用于 `http.fetch` / 插件网页 / 本地代理（`SharedPluginWebBackend`）。
//! 两侧必须一致，否则像小米运动健康这种未声明 `httpAllowlist` 的插件会被误拦。

use lifeboard_core::plugins::ctx::{AsyncCompletion, AsyncHost, AsyncQueue};
use lifeboard_core::plugins::package::PluginPackage;
use base64::Engine as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use super::http_codec::{classify_error, form_encode, is_textual_content, quote, string_at};
use super::proxy::ProxyPolicy;

const DEFAULT_TIMEOUT_MS: u64 = 15_000;
const MIN_TIMEOUT_MS: u64 = 1_000;
const MAX_TIMEOUT_MS: u64 = 60_000;
const MAX_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
/// 只挡 hop-by-hop 头：它们由传输层生成，插件给了也必须丢掉。
///
/// `cookie` 不在此列——Kotlin 版 `JsHttpBridge` 允许插件自己设 Cookie，
/// 插件（如小米健康）靠显式 Cookie 头完成登录与数据鉴权。
const HOP_BY_HOP_HEADERS: [&str; 3] = ["host", "content-length", "connection"];

struct StoredCookie {
    name: String,
    value: String,
    domain: String,
    path: String,
}

struct Session {
    cookies: Vec<StoredCookie>,
    headers: BTreeMap<String, String>,
    user_agent: Option<String>,
    follow_redirects: bool,
}

impl Session {
    fn new() -> Self {
        Self {
            cookies: Vec::new(),
            headers: BTreeMap::new(),
            user_agent: None,
            follow_redirects: true,
        }
    }
}

/// 单个插件的 HTTP 会话集合。
///
/// 各字段共享同一份状态（Arc），以便把阻塞请求丢到独立线程执行；
/// 插件线程只负责发起，不负责等待。
#[derive(Clone)]
pub struct ReqwestHost {
    /// manifest 的 `pinnedCaSha256`：`None` 表示不允许信任自签 CA，
    /// `runtime` 表示指纹由 `ctx.http.trustCa` 第二个参数在运行时给出。
    pinned_ca_declared: Option<String>,
    /// 已通过指纹校验的 CA（DER）。装进后续请求的信任根。
    /// 与 [`crate::plugins::ws::WsHub`] 共用同一份，`wss` 也用它。
    pinned_ca: Arc<Mutex<Option<Vec<u8>>>>,
    sessions: Arc<Mutex<BTreeMap<String, Session>>>,
    default_session: Arc<Mutex<String>>,
    last_error: Arc<Mutex<String>>,
    /// 按 (超时, 重定向, CA) 复用的 HTTP 客户端：内部连接池可复用，
    /// 避免回补时每个请求都新建客户端、重做 TLS 握手。
    clients: Arc<Mutex<BTreeMap<String, reqwest::blocking::Client>>>,
    /// 出站代理策略：跟随系统 / 直连 / 手动，每次请求现算
    proxy: ProxyPolicy,
    ws: Arc<crate::plugins::ws::WsHub>,
}

impl ReqwestHost {
    pub fn new(
        package: Arc<PluginPackage>,
        pinned_ca: Arc<Mutex<Option<Vec<u8>>>>,
        ws: Arc<crate::plugins::ws::WsHub>,
        proxy: ProxyPolicy,
    ) -> Self {
        Self {
            pinned_ca_declared: package.manifest.pinned_ca_sha256.clone(),
            pinned_ca,
            sessions: Arc::new(Mutex::new(BTreeMap::new())),
            default_session: Arc::new(Mutex::new("__default__".to_string())),
            last_error: Arc::new(Mutex::new(String::new())),
            clients: Arc::new(Mutex::new(BTreeMap::new())),
            proxy,
            ws,
        }
    }

    /// 把沉浸页 WebView 的 Cookie 写进默认会话。
    ///
    /// 这是桌面端 `ctx.auth.ensureSession` 的落点：Cookie 来自 WebView2，
    /// 插件用它自己的 `ctx.http` 走站点接口，不再需要跨窗口页面取数。
    pub fn adopt_cookies(&self, cookies: &[lifeboard_core::plugins::ctx::SessionCookie]) -> Result<(), String> {
        if cookies.is_empty() {
            return Ok(());
        }
        let key = self
            .default_session
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let mut guard = self.sessions.lock().unwrap_or_else(|error| error.into_inner());
        let session = guard.entry(key).or_insert_with(Session::new);
        for cookie in cookies {
            session.cookies.retain(|item| {
                !(item.name == cookie.name && item.domain == cookie.domain && item.path == cookie.path)
            });
            session.cookies.push(StoredCookie {
                name: cookie.name.clone(),
                value: cookie.value.clone(),
                domain: cookie.domain.clone(),
                path: cookie.path.clone(),
            });
        }
        Ok(())
    }

    /// 取（必要时创建）共享 HTTP 客户端。
    fn client_for(&self, timeout: u64, follow: bool) -> Result<reqwest::blocking::Client, String> {
        let ca = self
            .pinned_ca
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        // 代理也进缓存 key：设置在设置页切换后，下一次请求就会用新客户端
        let proxy = self.proxy.current();
        let key = format!(
            "{}|{}|{}|{}",
            timeout,
            follow,
            ca.as_deref().map(fingerprint_of).unwrap_or_default(),
            proxy.as_deref().unwrap_or("-")
        );
        if let Some(client) = self
            .clients
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&key)
            .cloned()
        {
            return Ok(client);
        }
        let mut builder = reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_millis(timeout))
            .redirect(if follow {
                reqwest::redirect::Policy::limited(10)
            } else {
                reqwest::redirect::Policy::none()
            });
        match proxy.as_deref() {
            Some(address) => {
                let parsed = reqwest::Proxy::all(address)
                    .map_err(|error| format!("代理地址不合法（{address}）：{error}"))?;
                builder = builder.proxy(parsed);
            }
            // 直连：显式忽略 `HTTP_PROXY/HTTPS_PROXY` 环境变量。
            // 代理软件关闭后残留的变量会让所有请求 `tcp connect error 10061`，
            // Kotlin/OkHttp 默认也不走系统代理，这里对齐同一语义。
            None => builder = builder.no_proxy(),
        }
        // 已通过指纹校验的自签 CA：只对本插件生效，不污染全局信任根
        if let Some(der) = ca {
            if let Ok(cert) = reqwest::Certificate::from_der(&der) {
                builder = builder.add_root_certificate(cert);
            }
        }
        let client = builder
            .build()
            .map_err(|error| format!("创建 HTTP 客户端失败：{error}"))?;
        self.clients
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(key, client.clone());
        Ok(client)
    }

    fn resolve_session(&self, raw: Option<&str>) -> String {
        match raw.map(str::trim).filter(|value| !value.is_empty()) {
            Some(name) => name.to_string(),
            None => self
                .default_session
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_else(|error| error.into_inner().clone()),
        }
    }

    fn with_session<T>(&self, name: &str, f: impl FnOnce(&mut Session) -> T) -> T {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let session = sessions
            .entry(name.to_string())
            .or_insert_with(Session::new);
        f(session)
    }

    fn push(&self, queue: AsyncQueue, token: String, result: Result<String, String>) {
        let completion = match result {
            Ok(result_json) => AsyncCompletion {
                token,
                result_json,
                error: None,
            },
            Err(error) => AsyncCompletion {
                token,
                result_json: "null".to_string(),
                error: Some(error),
            },
        };
        queue.push(completion);
    }

    fn record_error(&self, kind: &str) {
        if let Ok(mut guard) = self.last_error.lock() {
            *guard = kind.to_string();
        }
    }
}

impl AsyncHost for ReqwestHost {
    fn start(
        &self,
        name: &str,
        args_json: &str,
        token: String,
        queue: AsyncQueue,
    ) -> Result<(), String> {
        let args: Vec<Value> = serde_json::from_str(args_json).unwrap_or_default();
        // WS / LIVE 与 HTTP 共用同一个 AsyncHost 入口，连接表在 WsHub 内。
        if name.starts_with("ctx.ws.") || name.starts_with("ctx.live.") {
            return self.ws.start_async(name, args_json, token, queue);
        }
        if let Some(result) = self.sync_result(name, &args) {
            self.push(queue, token, result);
            return Ok(());
        }
        // HTTP 请求必须离开插件线程。
        //
        // `request` 内部用 `reqwest::blocking`，在这里同步执行会把插件用
        // `Promise.all` 发起的并发请求变成「一个接一个」——实测小米健康
        // 单日采集并发化后耗时毫无变化，根因就在这里。结果通过 AsyncQueue
        // 回投，由 `runtime.pump` 落地，与异步语义一致。
        let host = self.clone();
        let name = name.to_string();
        std::thread::Builder::new()
            .name("plugin-http".to_string())
            .spawn(move || {
                let result = if name == "ctx.http.caCertificate" {
                    host.ca_certificate(&args)
                } else {
                    host.request(&name, &args)
                };
                host.push(queue, token, result);
            })
            .map_err(|error| format!("启动 HTTP 请求线程失败：{error}"))?;
        Ok(())
    }

    fn sync_call(&self, name: &str, args_json: &str) -> Option<Result<String, String>> {
        let args: Vec<Value> = serde_json::from_str(args_json).unwrap_or_default();
        self.sync_result(name, &args)
    }
}

impl ReqwestHost {
    /// 纯本地的 HTTP 辅助函数：同步返回，不进异步队列。
    ///
    /// 插件会直接读这些函数的返回值（`session` / `cookieAll` / `form`…），
    /// 包成 Promise 会让它们拿到对象而不是值。
    fn sync_result(&self, name: &str, args: &[Value]) -> Option<Result<String, String>> {
        const SYNC_NAMES: [&str; 12] = [
            "ctx.http.form",
            "ctx.http.lastError",
            "ctx.http.session",
            "ctx.http.setHeader",
            "ctx.http.setUserAgent",
            "ctx.http.setFollowRedirects",
            "ctx.http.cookieGet",
            "ctx.http.cookieSet",
            "ctx.http.cookieRemove",
            "ctx.http.cookieClear",
            "ctx.http.cookieAll",
            "ctx.http.trustCa",
        ];
        if !SYNC_NAMES.contains(&name) {
            return None;
        }
        let compute = || -> Result<String, String> {
            match name {
                "ctx.http.form" => match args.first() {
                    Some(value) => form_encode(value)
                        .map(|text| quote(&text))
                        .ok_or_else(|| "form 需要对象或 [[key, value]] 数组作为参数".to_string()),
                    None => Err("form 需要对象或 [[key, value]] 数组作为参数".to_string()),
                },
                "ctx.http.lastError" => {
                    let kind = self
                        .last_error
                        .lock()
                        .map(|guard| guard.clone())
                        .unwrap_or_default();
                    Ok(if kind.is_empty() {
                        "null".to_string()
                    } else {
                        quote(&kind)
                    })
                }
                "ctx.http.session" => {
                    let key = self.resolve_session(args.first().and_then(Value::as_str));
                    let adopt = args.get(1).and_then(Value::as_bool).unwrap_or(true);
                    self.with_session(&key, |_| ());
                    if adopt {
                        if let Ok(mut guard) = self.default_session.lock() {
                            *guard = key.clone();
                        }
                    }
                    Ok(quote(&key))
                }
                "ctx.http.setHeader" => {
                    let session = self.resolve_session(args.first().and_then(Value::as_str));
                    let header = string_at(args, 1).ok_or("setHeader 需要 name")?;
                    let value = string_at(args, 2).unwrap_or_default();
                    self.with_session(&session, |state| {
                        state.headers.insert(header, value);
                    });
                    Ok("null".to_string())
                }
                "ctx.http.setUserAgent" => {
                    let session = self.resolve_session(args.first().and_then(Value::as_str));
                    let agent = string_at(args, 1);
                    self.with_session(&session, |state| state.user_agent = agent);
                    Ok("null".to_string())
                }
                "ctx.http.setFollowRedirects" => {
                    let session = self.resolve_session(args.first().and_then(Value::as_str));
                    let follow = args.get(1).and_then(Value::as_bool).unwrap_or(true);
                    self.with_session(&session, |state| state.follow_redirects = follow);
                    Ok("null".to_string())
                }
                "ctx.http.cookieGet" => {
                    let session = self.resolve_session(args.first().and_then(Value::as_str));
                    let cookie_name = string_at(args, 1).unwrap_or_default();
                    let domain = string_at(args, 2);
                    let found = self.with_session(&session, |state| {
                        state
                            .cookies
                            .iter()
                            .find(|cookie| {
                                cookie.name == cookie_name
                                    && domain.as_deref().map_or(true, |wanted| {
                                        cookie.domain == wanted
                                            || cookie.domain.ends_with(&format!(".{}", wanted))
                                    })
                            })
                            .map(|cookie| cookie.value.clone())
                    });
                    Ok(match found {
                        Some(value) => quote(&value),
                        None => "null".to_string(),
                    })
                }
                "ctx.http.cookieSet" => {
                    let session = self.resolve_session(args.first().and_then(Value::as_str));
                    let cookie_name = string_at(args, 1).ok_or("cookieSet 需要 name")?;
                    let value = string_at(args, 2).ok_or("cookieSet 需要 value")?;
                    let domain = string_at(args, 3).ok_or("cookieSet 需要 domain")?;
                    let path = string_at(args, 4).unwrap_or_else(|| "/".to_string());
                    self.with_session(&session, |state| {
                        state.cookies.retain(|cookie| {
                            !(cookie.name == cookie_name
                                && cookie.domain == domain
                                && cookie.path == path)
                        });
                        state.cookies.push(StoredCookie {
                            name: cookie_name,
                            value,
                            domain,
                            path,
                        });
                    });
                    Ok("null".to_string())
                }
                "ctx.http.cookieRemove" => {
                    let session = self.resolve_session(args.first().and_then(Value::as_str));
                    let cookie_name = string_at(args, 1).unwrap_or_default();
                    self.with_session(&session, |state| {
                        state.cookies.retain(|cookie| cookie.name != cookie_name);
                    });
                    Ok("null".to_string())
                }
                "ctx.http.cookieClear" => {
                    let session = self.resolve_session(args.first().and_then(Value::as_str));
                    self.with_session(&session, |state| state.cookies.clear());
                    Ok("null".to_string())
                }
                "ctx.http.cookieAll" => {
                    let session = self.resolve_session(args.first().and_then(Value::as_str));
                    // Kotlin `jar.snapshot().toString()` 返回 `{name: value}` 对象，
                    // 不是数组；dsh 按对象遍历取 Cookie 头，形状必须一致。
                    let map = self.with_session(&session, |state| {
                        let mut object = serde_json::Map::new();
                        for cookie in &state.cookies {
                            object.insert(cookie.name.clone(), Value::String(cookie.value.clone()));
                        }
                        Value::Object(object)
                    });
                    Ok(map.to_string())
                }
                "ctx.http.trustCa" => self.trust_ca(args),
                other => Err(format!("unknown sync http: {other}")),
            }
        };
        Some(compute())
    }
}

impl ReqwestHost {
    /// `ctx.http.trustCa(base64Der[, expectedFingerprint])`：
    /// 校验证书指纹后把这张自签 CA 装进后续请求的信任根。
    fn trust_ca(&self, args: &[Value]) -> Result<String, String> {
        let declared = self
            .pinned_ca_declared
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "本插件未在 manifest 声明 pinnedCaSha256，不能信任自签证书".to_string())?;
        let expected = if declared.eq_ignore_ascii_case("runtime") {
            normalize_fingerprint(string_at(args, 1).as_deref().unwrap_or("")).ok_or_else(|| {
                "manifest 为 runtime 模式，trustCa 需要第二个参数：期望的 CA 指纹（64 位十六进制）"
                    .to_string()
            })?
        } else {
            normalize_fingerprint(declared)
                .ok_or_else(|| format!("manifest 的 pinnedCaSha256 不是合法指纹：{declared}"))?
        };
        let base64_text = string_at(args, 0).ok_or("trustCa 需要 CA 证书的 base64")?;
        let cleaned: String = base64_text.chars().filter(|ch| !ch.is_whitespace()).collect();
        let der = base64::engine::general_purpose::STANDARD
            .decode(cleaned.as_bytes())
            .map_err(|_| "trustCa 的 base64 无法解码".to_string())?;
        if der.is_empty() {
            return Err("trustCa 的证书为空".to_string());
        }
        let actual = fingerprint_of(&der);
        if actual != expected {
            // 指纹不符时绝不能装：这一步是防中间人的关键
            return Err(format!("CA 指纹不符：声明 {expected}，实际 {actual}"));
        }
        if reqwest::Certificate::from_der(&der).is_err() {
            return Err("trustCa 的证书不是有效的 DER".to_string());
        }
        *self.pinned_ca.lock().unwrap_or_else(|error| error.into_inner()) = Some(der);
        // CA 变了，之前按旧信任根构建的客户端不能再用
        self.clients
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
        Ok("null".to_string())
    }

    /// `ctx.http.caCertificate(url)`：用不校验 TLS 的通道取回公开的 CA 证书。
    /// 安全性由随后的 `trustCa` 指纹比对保证。
    fn ca_certificate(&self, args: &[Value]) -> Result<String, String> {
        let url_text = string_at(args, 0).ok_or("caCertificate 需要 url")?;
        if !url_text.to_ascii_lowercase().starts_with("https://") {
            return Err("caCertificate 只支持 https 地址".to_string());
        }
        let parsed = reqwest::Url::parse(&url_text)
            .map_err(|_| format!("caCertificate 的 url 非法：{url_text}"))?;
        let mut client_builder = reqwest::blocking::Client::builder()
            .danger_accept_invalid_certs(true)
            .timeout(std::time::Duration::from_millis(DEFAULT_TIMEOUT_MS));
        match self.proxy.current() {
            Some(address) => {
                let parsed = reqwest::Proxy::all(&address)
                    .map_err(|error| format!("代理地址不合法（{address}）：{error}"))?;
                client_builder = client_builder.proxy(parsed);
            }
            None => client_builder = client_builder.no_proxy(),
        }
        let client = client_builder
            .build()
            .map_err(|error| format!("创建 HTTP 客户端失败：{error}"))?;
        let response = client
            .get(parsed)
            .send()
            .map_err(|error| format!("取回 CA 证书失败：{error}"))?;
        if !response.status().is_success() {
            return Err(format!("取回 CA 证书失败：HTTP {}", response.status().as_u16()));
        }
        let bytes = response
            .bytes()
            .map_err(|error| format!("读取 CA 证书失败：{error}"))?;
        Ok(quote(&base64::engine::general_purpose::STANDARD.encode(&bytes)))
    }

    fn request(&self, name: &str, args: &[Value]) -> Result<String, String> {
        let (method, url, body, options, session_name) = match name {
            "ctx.http.get" => (
                "GET".to_string(),
                string_at(args, 0),
                None,
                args.get(1),
                string_at(args, 2),
            ),
            "ctx.http.post" => (
                "POST".to_string(),
                string_at(args, 0),
                string_at(args, 1),
                args.get(2),
                string_at(args, 3),
            ),
            "ctx.http.request" => (
                string_at(args, 0)
                    .map(|value| value.to_uppercase())
                    .unwrap_or_else(|| "GET".to_string()),
                string_at(args, 1),
                string_at(args, 2),
                args.get(3),
                string_at(args, 4),
            ),
            "ctx.http.postForm" => {
                let encoded = args
                    .get(1)
                    .and_then(form_encode)
                    .ok_or_else(|| "postForm 需要对象或 [[key, value]] 数组作为参数".to_string())?;
                (
                    "POST".to_string(),
                    string_at(args, 0),
                    Some(encoded),
                    args.get(2),
                    string_at(args, 3),
                )
            }
            other => return Err(format!("unknown host function: {other}")),
        };
        let url_text = url.ok_or_else(|| format!("{name} 需要 url"))?;
        let parsed = reqwest::Url::parse(url_text.trim())
            .map_err(|_| format!("url 不合法：{}", url_text.chars().take(120).collect::<String>()))?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err(format!("只支持 http/https，当前为 {}", parsed.scheme()));
        }

        let session_key = self.resolve_session(session_name.as_deref());
        let (mut headers, user_agent, follow) = self.with_session(&session_key, |state| {
            let headers = state.headers.clone();
            (headers, state.user_agent.clone(), state.follow_redirects)
        });

        let options = options.and_then(Value::as_object);
        if let Some(options) = options {
            if let Some(map) = options.get("headers").and_then(Value::as_object) {
                for (key, value) in map {
                    if let Some(text) = value.as_str() {
                        headers.insert(key.clone(), text.to_string());
                    }
                }
            }
            if let Some(content_type) = options.get("contentType").and_then(Value::as_str) {
                headers.insert("content-type".to_string(), content_type.to_string());
            }
        }
        if let Some(agent) = user_agent {
            headers.entry("user-agent".to_string()).or_insert(agent);
        }
        if body.is_some() {
            headers
                .entry("content-type".to_string())
                .or_insert_with(|| "application/json; charset=utf-8".to_string());
        }

        // Cookie：插件显式给了就用插件的（Kotlin 版语义）；没给才用宿主会话 jar 兜底。
        // 早先无条件用 jar 覆盖，等于把插件拼好的 Cookie 头整个丢掉——
        // 表现为插件「已登录但所有请求 401」，登录时还会被 passport 当成匿名客户端。
        let plugin_cookie = headers
            .keys()
            .any(|key| key.eq_ignore_ascii_case("cookie"));
        if !plugin_cookie {
            let cookie_header = self.with_session(&session_key, |state| {
                cookie_header_for(state, &parsed)
            });
            if let Some(cookie) = cookie_header {
                headers.insert("cookie".to_string(), cookie);
            }
        }

        let timeout = options
            .and_then(|map| map.get("timeoutMs"))
            .and_then(Value::as_u64)
            .map(|value| value.clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS))
            .unwrap_or(DEFAULT_TIMEOUT_MS);
        let follow = options
            .and_then(|map| map.get("followRedirects"))
            .and_then(Value::as_bool)
            .unwrap_or(follow);

        let client = self.client_for(timeout, follow)?;

        let method = reqwest::Method::from_bytes(method.as_bytes())
            .map_err(|_| format!("请求方法不合法：{method}"))?;
        let mut builder = client.request(method.clone(), parsed.clone());
        let mut header_map = reqwest::header::HeaderMap::new();
        for (key, value) in &headers {
            if HOP_BY_HOP_HEADERS.contains(&key.to_ascii_lowercase().as_str()) {
                continue;
            }
            if let (Ok(name), Ok(value)) = (
                reqwest::header::HeaderName::from_bytes(key.as_bytes()),
                reqwest::header::HeaderValue::from_str(value),
            ) {
                header_map.insert(name, value);
            }
        }
        builder = builder.headers(header_map);
        if method != reqwest::Method::GET && method != reqwest::Method::HEAD {
            builder = builder.body(body.unwrap_or_default());
        }

        match builder.send() {
            Ok(response) => {
                let status = response.status().as_u16();
                let ok = response.status().is_success();
                let mut header_object = serde_json::Map::new();
                for (key, value) in response.headers() {
                    header_object.insert(
                        key.as_str().to_ascii_lowercase(),
                        Value::String(value.to_str().unwrap_or("").to_string()),
                    );
                }
                let set_cookie: Vec<Value> = response
                    .headers()
                    .get_all("set-cookie")
                    .iter()
                    .filter_map(|value| value.to_str().ok())
                    .map(|value| Value::String(value.to_string()))
                    .collect();
                self.with_session(&session_key, |state| {
                    for raw in &set_cookie {
                        if let Some(value) = raw.as_str() {
                            store_cookie(state, value, &parsed);
                        }
                    }
                });
                // 按 Content-Length 预判 + 流式读取，超过上限即中止，不先整体读入内存
                let bytes = super::web::read_body_capped(response, MAX_RESPONSE_BYTES)?;
                let textual = is_textual_content(&header_object);
                let body_text = if textual {
                    String::from_utf8_lossy(&bytes).into_owned()
                } else {
                    String::new()
                };
                let parsed_json = serde_json::from_str::<Value>(&body_text).unwrap_or(Value::Null);
                let body_base64 = if textual {
                    Value::Null
                } else {
                    json!(base64::Engine::encode(
                        &base64::engine::general_purpose::STANDARD,
                        &bytes
                    ))
                };
                Ok(json!({
                    "status": status,
                    "ok": ok,
                    "body": body_text,
                    "bodyBase64": body_base64,
                    "json": parsed_json,
                    "headers": header_object,
                    "setCookie": set_cookie,
                })
                .to_string())
            }
            Err(error) => {
                let kind = classify_error(&error);
                self.record_error(kind);
                // reqwest 的 Display 只有「error sending request for url」，
                // 不带超时 / 连接重置等真正原因；不展开 source 链，
                // 插件日志里就只剩一句无从排查的外层文案。
                let detail = error_chain(&error);
                if detail.is_empty() {
                    Err(error.to_string())
                } else {
                    Err(format!("{}（{}）", error, detail))
                }
            }
        }
    }
}

/// 展开 reqwest 错误的底层原因链（超时、连接重置、DNS 等）。
///
/// `Error::to_string()` 只给外层「error sending request for url」，
/// 真正原因在 `source()` 链里。插件日志会把这些文案直接给用户看，
/// 少了这一段，排查方向只能靠猜。
fn error_chain(error: &reqwest::Error) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        parts.push(cause.to_string());
        source = cause.source();
    }
    parts.join(" -> ")
}

/// 规范化 64 位十六进制指纹：去空白、转小写；非法返回 None。
fn normalize_fingerprint(raw: &str) -> Option<String> {    let hex = raw.trim().to_ascii_lowercase();
    if hex.len() == 64 && hex.chars().all(|ch| ch.is_ascii_hexdigit()) {
        Some(hex)
    } else {
        None
    }
}

/// DER 证书的 SHA-256 指纹（小写十六进制），与 Kotlin `PluginTls.fingerprintOf` 一致。
fn fingerprint_of(der: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(der);
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn store_cookie(session: &mut Session, raw: &str, url: &reqwest::Url) {
    let mut parts = raw.split(';');
    let Some(first) = parts.next() else { return };
    let Some((name, value)) = first.split_once('=') else {
        return;
    };
    let name = name.trim();
    if name.is_empty() {
        return;
    }
    let mut domain = url.host_str().unwrap_or("").to_lowercase();
    let mut path = "/".to_string();
    for attribute in parts {
        let attribute = attribute.trim();
        if let Some((key, value)) = attribute.split_once('=') {
            match key.trim().to_ascii_lowercase().as_str() {
                "domain" => domain = value.trim().trim_start_matches('.').to_lowercase(),
                "path" => path = value.trim().to_string(),
                _ => {}
            }
        }
    }
    session.cookies.retain(|cookie| {
        !(cookie.name == name && cookie.domain == domain && cookie.path == path)
    });
    session.cookies.push(StoredCookie {
        name: name.to_string(),
        value: value.trim().to_string(),
        domain,
        path,
    });
}

fn cookie_header_for(session: &Session, url: &reqwest::Url) -> Option<String> {
    let host = url.host_str().unwrap_or("").to_lowercase();
    let path = url.path();
    let pairs: Vec<String> = session
        .cookies
        .iter()
        .filter(|cookie| {
            let domain_match = host == cookie.domain || host.ends_with(&format!(".{}", cookie.domain));
            domain_match && path.starts_with(&cookie.path)
        })
        .map(|cookie| format!("{}={}", cookie.name, cookie.value))
        .collect();
    if pairs.is_empty() {
        None
    } else {
        Some(pairs.join("; "))
    }
}
