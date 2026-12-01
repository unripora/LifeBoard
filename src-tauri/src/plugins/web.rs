//! 插件网页入口与受控网络（实现核心 `PluginWeb`）。
//!
//! 网页资源从插件包内的 `web/` 目录读取；`http.fetch` 与 `ctx.http.*`
//! 共用 manifest 白名单规则。非 2xx 仍算 `ok=true`，状态码交给插件判断。

use super::http_codec::host_allowed;
use super::PluginRegistry;
use crate::platform::files;
use lifeboard_core::platform::plugin::{PluginWeb, PluginWebPage, PluginWebRequest, PluginWebResult};
use std::collections::BTreeMap;
use std::sync::Arc;

const MAX_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS: u64 = 15_000;

/// 插件网页/受控网络后端。
pub struct DesktopWeb {
    registry: Arc<PluginRegistry>,
}

impl DesktopWeb {
    pub fn new(registry: Arc<PluginRegistry>) -> Self {
        Self { registry }
    }
}

impl PluginWeb for DesktopWeb {
    fn page(&self, plugin_id: &str) -> Option<PluginWebPage> {
        let entry = self.registry.find(plugin_id)?;
        let archive = files::read_archive(&entry.archive_name).ok()?;
        for candidate in ["web/index.html", "index.html"] {
            if let Some(bytes) = archive.get(candidate) {
                return Some(PluginWebPage {
                    entry: candidate.to_string(),
                    html: String::from_utf8_lossy(bytes).into_owned(),
                });
            }
        }
        None
    }

    fn fetch(&self, plugin_id: &str, request: &PluginWebRequest) -> PluginWebResult {
        let Some(entry) = self.registry.find(plugin_id) else {
            return failure("插件未加载");
        };
        let url = match reqwest::Url::parse(request.url.trim()) {
            Ok(url) if url.scheme() == "http" || url.scheme() == "https" => url,
            _ => return failure("url 不合法，只支持 http/https"),
        };
        if entry.package.manifest.http_allowlist.is_empty() {
            return failure("插件未在 manifest 声明网络白名单（httpAllowlist）");
        }
        if !host_allowed(url.host_str().unwrap_or(""), &entry.package.manifest.http_allowlist) {
            return failure(&format!(
                "域名不在白名单：{}",
                url.host_str().unwrap_or("")
            ));
        }

        let timeout = request
            .timeout_ms
            .map(|value| value.clamp(1_000, 60_000) as u64)
            .unwrap_or(DEFAULT_TIMEOUT_MS);
        let client = match reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_millis(timeout))
            .build()
        {
            Ok(client) => client,
            Err(error) => return failure(&format!("创建 HTTP 客户端失败：{error}")),
        };
        let method = reqwest::Method::from_bytes(request.method.trim().to_uppercase().as_bytes())
            .unwrap_or(reqwest::Method::GET);
        let mut builder = client.request(method, url);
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
        if let Some(body) = &request.body {
            builder = builder.body(body.clone());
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
                let bytes = match response.bytes() {
                    Ok(bytes) => bytes,
                    Err(error) => return failure(&format!("读取响应体失败：{error}")),
                };
                if bytes.len() > MAX_RESPONSE_BYTES {
                    return failure("响应体超过 10 MiB 上限");
                }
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
                PluginWebResult {
                    ok: true,
                    status: status as i64,
                    headers: header_map,
                    body,
                    body_base64,
                    error: None,
                }
            }
            Err(error) => failure(&error.to_string()),
        }
    }
}

fn failure(message: &str) -> PluginWebResult {
    PluginWebResult {
        ok: false,
        status: 0,
        headers: BTreeMap::new(),
        body: String::new(),
        body_base64: None,
        error: Some(message.to_string()),
    }
}
