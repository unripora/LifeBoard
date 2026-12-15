//! 宿主友好的窄接口：请求与响应只用普通 Rust 类型，不向消费方暴露 rama 类型。
//!
//! 桌面壳与 Android UniFFI 共用这一层，避免每个消费方各自依赖 rama 并重复实现
//! 请求构造、响应体读取与截断。

use std::time::Duration;

use rama::extensions::ExtensionsRef as _;
use rama::futures::StreamExt as _;
use rama::http::{Body, HeaderName, HeaderValue, Request, Version};

use crate::client::{ExchangeInfo, HttpEgressClient};
use crate::error::NetError;

/// 一次出站请求。
#[derive(Debug, Clone)]
pub struct SimpleRequest {
    /// HTTP 方法，原样写入请求行。
    pub method: String,
    /// 绝对地址，仅支持 http/https。
    pub url: String,
    /// 按给定顺序写入请求头；非法名称或值直接跳过。
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    /// 建连（含选址与 TLS/ECH 握手）超时。
    pub connect_timeout: Duration,
    /// 建连后等待响应头的超时。
    pub head_timeout: Duration,
    /// 读取响应体时相邻数据块之间允许的最长间隔；`None` 表示不限。
    pub read_timeout: Option<Duration>,
    /// 响应体字节上限，超出即截断并置 [`SimpleResponse::truncated`]。
    pub max_body_bytes: usize,
}

/// 一次出站响应。响应体已按 `Accept-Encoding` 解压。
#[derive(Debug, Default)]
pub struct SimpleResponse {
    pub status: u16,
    /// 响应头按上游顺序原样保留（未做小写化，可能含重复项）。
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// 响应体超过上限被截断
    pub truncated: bool,
    /// `1.0` / `1.1` / `2.0` / `3.0`
    pub http_version: &'static str,
    pub reused: bool,
    /// 本次连接注入了 ECH 配置
    pub ech_applied: bool,
    /// 对端接受了 ECH
    pub ech_accepted: bool,
}

impl SimpleResponse {
    /// 取第一个同名响应头（名称大小写不敏感）。
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

/// 经指纹出口发送一次请求并按上限读取响应体。
pub async fn send(
    client: &HttpEgressClient,
    request: SimpleRequest,
) -> Result<SimpleResponse, NetError> {
    let SimpleRequest {
        method,
        url,
        headers,
        body,
        connect_timeout,
        head_timeout,
        read_timeout,
        max_body_bytes,
    } = request;

    let mut builder = Request::builder().method(method.as_str()).uri(url.as_str());
    for (name, value) in &headers {
        match (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            (Ok(name), Ok(value)) => builder = builder.header(name, value),
            _ => continue,
        }
    }
    let body = match body {
        Some(bytes) => Body::from(bytes),
        None => Body::empty(),
    };
    let request = builder
        .body(body)
        .map_err(|error| NetError::InvalidUrl(format!("请求无法构造：{error}")))?;

    let response = client
        .send(request, Some(connect_timeout), Some(head_timeout))
        .await
        .map_err(NetError::response_head)?;

    let info = response.extensions().get_ref::<ExchangeInfo>().cloned();
    let mut result = SimpleResponse {
        status: response.status().as_u16(),
        headers: response
            .headers()
            .iter()
            // 非 ASCII 头值（如中文文件名）按 UTF-8 宽松解码，不整条丢弃
            .map(|(name, value)| {
                (
                    name.as_str().to_owned(),
                    String::from_utf8_lossy(value.as_bytes()).into_owned(),
                )
            })
            .collect(),
        http_version: match info.as_ref().map(|info| info.version) {
            Some(Version::HTTP_2) => "2.0",
            Some(Version::HTTP_3) => "3.0",
            Some(Version::HTTP_10) => "1.0",
            _ => "1.1",
        },
        reused: info.as_ref().is_some_and(|info| info.reused),
        ech_applied: info.as_ref().is_some_and(|info| info.ech_applied),
        ech_accepted: info.as_ref().is_some_and(|info| info.ech_accepted),
        ..SimpleResponse::default()
    };

    let mut stream = response.into_body().into_data_stream();
    loop {
        let next = match read_timeout {
            Some(limit) => tokio::time::timeout(limit, stream.next())
                .await
                .map_err(|_| NetError::ReceiveTimeout)?,
            None => stream.next().await,
        };
        let Some(chunk) = next else { break };
        let chunk = chunk.map_err(NetError::response_body)?;
        if result.body.len() + chunk.len() > max_body_bytes {
            let take = max_body_bytes.saturating_sub(result.body.len());
            result.body.extend_from_slice(&chunk[..take]);
            result.truncated = true;
            break;
        }
        result.body.extend_from_slice(&chunk);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_lookup_is_case_insensitive() {
        let response = SimpleResponse {
            headers: vec![
                ("Content-Type".into(), "text/html".into()),
                ("Set-Cookie".into(), "a=1".into()),
                ("Set-Cookie".into(), "b=2".into()),
            ],
            ..SimpleResponse::default()
        };
        assert_eq!(response.header("content-type"), Some("text/html"));
        assert_eq!(response.header("set-cookie"), Some("a=1"));
        assert_eq!(response.header("missing"), None);
    }
}
