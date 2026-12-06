//! 本地代理装配（对齐 Kotlin `PluginProxyServer`）。
//!
//! 端口/令牌/白名单/审计都由核心 [`ProxyService`] 实现，这里只提供
//! 「读 manifest 白名单 + 真正出站请求」的后端，以及配置落盘位置。

use crate::platform::files;
use crate::plugins::web::{allowlist_redirect_policy, describe_error, read_body_capped};
use crate::plugins::PluginRegistry;
use lifeboard_core::platform::plugin::PluginScope;
use lifeboard_core::proxy::{FetchRequest, FetchResult, ProxyBackend, ProxyService, ProxyStore};
use std::collections::BTreeMap;
use std::sync::Arc;

const MAX_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS: u64 = 30_000;

/// 与 Kotlin 同路径：`~/.lifeboard/plugins/.proxy.json`。
pub fn config_path() -> std::path::PathBuf {
    files::lifeboard_dir().join("plugins").join(".proxy.json")
}

/// 装配代理服务；配置已启用时由壳在窗口就绪后调用 `restore()`。
pub fn build_proxy(registry: Arc<PluginRegistry>) -> Arc<ProxyService> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    Arc::new(ProxyService::new(
        ProxyStore::open(&path),
        Arc::new(ReqwestProxyBackend::new(registry)),
    ))
}

struct ReqwestProxyBackend {
    registry: Arc<PluginRegistry>,
}

impl ReqwestProxyBackend {
    fn new(registry: Arc<PluginRegistry>) -> Self {
        Self { registry }
    }
}

impl ProxyBackend for ReqwestProxyBackend {
    fn manifest_allowlist(&self, plugin_id: &str) -> Option<Vec<String>> {
        // 撤销信任后插件仍留在盘面里，但 manifest 白名单不能继续可用：
        // 代理端已有令牌的请求也应被拒绝为「插件未安装或 manifest 不可读」。
        self.registry
            .find_trusted(plugin_id)
            .map(|entry| entry.package.manifest.http_allowlist.clone())
    }

    fn effective_allowlist(&self, plugin_id: &str) -> Option<Vec<String>> {
        self.manifest_allowlist(plugin_id)
    }

    fn fetch(&self, plugin_id: &str, request: FetchRequest) -> FetchResult {
        let timeout = request
            .timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(1_000, 120_000);
        // 每一跳重定向都用核心给出的生效白名单（覆盖值优先）重新校验；
        // Cookie 与网页入口共用注册表里的会话。网页入口目前是插件级，
        // 代理流量统一走默认实例；多实例页面在 M4 接线后再按实例路由。
        let scope = PluginScope::plugin(plugin_id);
        let client = match reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_millis(timeout))
            .redirect(allowlist_redirect_policy(request.allowlist.clone()))
            .cookie_provider(self.registry.cookies().jar(&scope))
            .build()
        {
            Ok(client) => client,
            Err(error) => return failed(&format!("创建 HTTP 客户端失败：{error}")),
        };
        let method = reqwest::Method::from_bytes(request.method.to_uppercase().as_bytes())
            .unwrap_or(reqwest::Method::GET);
        let mut builder = client.request(method, &request.url);
        let mut headers = reqwest::header::HeaderMap::new();
        for (key, value) in &request.headers {
            if let (Ok(name), Ok(value)) = (
                reqwest::header::HeaderName::from_bytes(key.as_bytes()),
                reqwest::header::HeaderValue::from_str(value),
            ) {
                headers.insert(name, value);
            }
        }
        builder = builder.headers(headers);
        if let Some(body) = request.body {
            builder = builder.body(body);
        }
        match builder.send() {
            Ok(response) => {
                let status = response.status().as_u16();
                let mut header_map = BTreeMap::new();
                for (key, value) in response.headers() {
                    header_map.insert(
                        key.as_str().to_ascii_lowercase(),
                        value.to_str().unwrap_or("").to_string(),
                    );
                }
                let textual = header_map
                    .get("content-type")
                    .map(|value| {
                        !(value.starts_with("image/")
                            || value.starts_with("audio/")
                            || value.starts_with("video/")
                            || value.contains("octet-stream"))
                    })
                    .unwrap_or(true);
                let bytes = match read_body_capped(response, MAX_RESPONSE_BYTES) {
                    Ok(bytes) => bytes,
                    Err(message) => return failed(&message),
                };
                let body = if textual {
                    String::from_utf8_lossy(&bytes).into_owned()
                } else {
                    String::new()
                };
                let body_base64 = if textual {
                    None
                } else {
                    Some(base64::Engine::encode(
                        &base64::engine::general_purpose::STANDARD,
                        &bytes,
                    ))
                };
                FetchResult {
                    ok: true,
                    status,
                    headers: header_map,
                    body,
                    body_base64,
                    error: None,
                }
            }
            Err(error) => failed(&describe_error(&error)),
        }
    }
}

fn failed(message: &str) -> FetchResult {
    FetchResult {
        ok: false,
        status: 0,
        headers: BTreeMap::new(),
        body: String::new(),
        body_base64: None,
        error: Some(message.to_string()),
    }
}
