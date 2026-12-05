//! Cloudflare Worker + R2 同步通道（Bearer token）。
//!
//! 与 WebDAV 通道的差异只有鉴权头：对象存储没有目录，`ensure_dir` 直接成功。
//! 合并、落地、条件写协议完全复用 core 的 `run_sync`。

use lifeboard_core::services::sync::{RemoteObject, SyncTransport, TransportError};
use reqwest::blocking::Client;
use reqwest::header::{CONTENT_TYPE, ETAG, IF_MATCH};
use reqwest::Method;
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

pub struct CloudflareTransport {
    client: Client,
    token: String,
}

impl CloudflareTransport {
    /// `proxy` 为手动代理地址；`None` 时跟随系统/环境变量。
    pub fn new(token: String, proxy: Option<&str>) -> Result<Self, TransportError> {
        let mut builder = Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .user_agent("LifeBoard/1.0")
            // Worker 不需要重定向；禁用可避免凭证被带到其他主机
            .redirect(reqwest::redirect::Policy::none());
        if let Some(url) = proxy.filter(|value| !value.trim().is_empty()) {
            builder = builder.proxy(
                reqwest::Proxy::all(url)
                    .map_err(|error| TransportError::Protocol(format!("代理地址无效：{error}")))?,
            );
        }
        let client = builder
            .build()
            .map_err(|error| TransportError::Network(format!("HTTP 客户端创建失败：{error}")))?;
        Ok(Self { client, token })
    }

    fn send(
        &self,
        method: Method,
        url: &str,
        body: Option<&[u8]>,
        if_match: Option<&str>,
    ) -> Result<(u16, Vec<u8>, Option<String>), TransportError> {
        let mut request = self
            .client
            .request(method, url)
            .bearer_auth(&self.token);
        if let Some(bytes) = body {
            request = request
                .header(CONTENT_TYPE, "application/octet-stream")
                .body(bytes.to_vec());
        }
        if let Some(tag) = if_match {
            // Worker 内部会去掉引号再比较，这里按标准补引号
            request = request.header(IF_MATCH, format!("\"{}\"", tag.trim_matches('"')));
        }

        let response = request
            .send()
            .map_err(|error| TransportError::Network(error.to_string()))?;
        let status = response.status().as_u16();
        let etag = response
            .headers()
            .get(ETAG)
            .and_then(|value| value.to_str().ok())
            .map(normalize_etag);
        let bytes = response
            .bytes()
            .map_err(|error| TransportError::Network(error.to_string()))?
            .to_vec();
        Ok((status, bytes, etag))
    }
}

impl SyncTransport for CloudflareTransport {
    fn ensure_dir(&self, _url: &str) -> Result<(), TransportError> {
        // R2 是平坦命名空间，目录不存在也无需创建
        Ok(())
    }

    fn get(&self, url: &str) -> Result<Option<RemoteObject>, TransportError> {
        let (status, bytes, etag) = self.send(Method::GET, url, None, None)?;
        match status {
            200 | 206 => Ok(Some(RemoteObject { bytes, etag })),
            404 => Ok(None),
            401 | 403 => Err(TransportError::Unauthorized),
            other => Err(TransportError::Protocol(format!("GET 返回 {other}"))),
        }
    }

    fn put(
        &self,
        url: &str,
        body: &[u8],
        if_match: Option<&str>,
    ) -> Result<Option<String>, TransportError> {
        let (status, _, etag) = self.send(Method::PUT, url, Some(body), if_match)?;
        match status {
            200 | 201 | 204 => Ok(etag),
            412 => Err(TransportError::PreconditionFailed),
            401 | 403 => Err(TransportError::Unauthorized),
            other => Err(TransportError::Protocol(format!("PUT 返回 {other}"))),
        }
    }
}

fn normalize_etag(raw: &str) -> String {
    raw.trim()
        .trim_start_matches("W/")
        .trim_matches('"')
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn etag_去掉弱校验前缀与引号() {
        assert_eq!(normalize_etag("\"abc123\""), "abc123");
        assert_eq!(normalize_etag("W/\"abc123\""), "abc123");
        assert_eq!(normalize_etag("abc123"), "abc123");
    }
}
