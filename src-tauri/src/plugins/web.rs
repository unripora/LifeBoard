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
/// 与 reqwest 默认策略相同的最大跳数
const MAX_REDIRECTS: usize = 10;

/// 跟随重定向，但每一跳都重新校验 scheme 与域名白名单。
///
/// reqwest 默认策略会无条件跟随 3xx，白名单只拦得住首个 URL：
/// 白名单内的站点一个 302 就能把请求带到内网或任意域名（SSRF）。
pub(crate) fn allowlist_redirect_policy(allowlist: Vec<String>) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error(format!("重定向次数超过 {MAX_REDIRECTS} 次"));
        }
        let url = attempt.url();
        let scheme_ok = url.scheme() == "http" || url.scheme() == "https";
        let host = url.host_str().unwrap_or("").to_string();
        if scheme_ok && host_allowed(&host, &allowlist) {
            attempt.follow()
        } else {
            attempt.error(format!("重定向目标不在白名单：{host}"))
        }
    })
}

/// 读取响应体，超过 `max` 字节即中止。
///
/// 先按 Content-Length 预判，再用 `take(max + 1)` 流式读取：
/// 不会先把超大（或无 Content-Length 的）响应整个读进内存再判断。
pub(crate) fn read_body_capped(
    response: reqwest::blocking::Response,
    max: usize,
) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let too_large = || format!("响应体超过 {} MiB 上限", max / 1024 / 1024);
    if response.content_length().map(|len| len > max as u64).unwrap_or(false) {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    response
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取响应体失败：{error}"))?;
    if bytes.len() > max {
        return Err(too_large());
    }
    Ok(bytes)
}

/// reqwest 错误连同底层原因（如重定向被白名单拦截的说明）一起展示。
pub(crate) fn describe_error(error: &reqwest::Error) -> String {
    match std::error::Error::source(error) {
        Some(source) => format!("{error}（{source}）"),
        None => error.to_string(),
    }
}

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
            .redirect(allowlist_redirect_policy(
                entry.package.manifest.http_allowlist.clone(),
            ))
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
                let bytes = match read_body_capped(response, MAX_RESPONSE_BYTES) {
                    Ok(bytes) => bytes,
                    Err(message) => return failure(&message),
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
                PluginWebResult {
                    ok: true,
                    status: status as i64,
                    headers: header_map,
                    body,
                    body_base64,
                    error: None,
                }
            }
            Err(error) => failure(&describe_error(&error)),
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

#[cfg(test)]
mod tests {
    use super::{allowlist_redirect_policy, describe_error, read_body_capped};
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// 起一个只回固定响应的本地服务，返回端口。
    fn serve_once(response: String) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(response.as_bytes());
            }
        });
        port
    }

    #[test]
    fn 重定向到白名单外域名被拦截() {
        let port = serve_once(
            "HTTP/1.1 302 Found\r\nLocation: http://localhost:1/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .into(),
        );
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .redirect(allowlist_redirect_policy(vec!["127.0.0.1".into()]))
            .build()
            .unwrap();
        let error = client
            .get(format!("http://127.0.0.1:{port}/"))
            .send()
            .expect_err("白名单外的重定向必须失败");
        assert!(error.is_redirect(), "{error}");
        assert!(describe_error(&error).contains("localhost"), "{}", describe_error(&error));
    }

    #[test]
    fn 响应体超限按content_length预判与流式中止() {
        let client = reqwest::blocking::Client::builder().no_proxy().build().unwrap();
        // 声明长度超限：不读体直接拒绝
        let port = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n".into(),
        );
        let response = client.get(format!("http://127.0.0.1:{port}/")).send().unwrap();
        assert!(read_body_capped(response, 10).unwrap_err().contains("上限"));

        // 无 Content-Length（读到连接关闭）：流式读到上限即中止
        let port = serve_once(format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{}",
            "x".repeat(64)
        ));
        let response = client.get(format!("http://127.0.0.1:{port}/")).send().unwrap();
        assert!(read_body_capped(response, 10).unwrap_err().contains("上限"));

        // 未超限：原样返回
        let port = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello".into(),
        );
        let response = client.get(format!("http://127.0.0.1:{port}/")).send().unwrap();
        assert_eq!(read_body_capped(response, 10).unwrap(), b"hello");
    }
}
