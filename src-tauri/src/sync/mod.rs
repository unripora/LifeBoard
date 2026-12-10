//! 桌面同步通道：WebDAV（Basic 认证）。
//!
//! 只负责搬字节；合并与落地在 `lifeboard_core::services::sync`。
//! 认证走应用专用密码（坚果云/群晖/Nextcloud 均支持 Basic）。
//! 重定向手动跟随，且不把凭据带到其他主机。

// M4 接线前先允许未使用：本模块由同步编排调用，UI 入口在 M4 落地。
#![allow(dead_code)]

pub mod cloudflare;
pub mod config;
pub mod packages;
pub mod service;

pub use cloudflare::CloudflareTransport;

use lifeboard_core::services::sync::{RemoteObject, SyncTransport, TransportError};
use reqwest::blocking::Client;
use reqwest::header::{CONTENT_TYPE, ETAG, IF_MATCH, LOCATION};
use reqwest::Method;
use std::time::Duration;

/// 默认超时：同步包很小，15 秒足够；连接单独收紧到 8 秒。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REDIRECTS: usize = 4;

pub struct WebdavTransport {
    client: Client,
    user: String,
    password: String,
}

impl WebdavTransport {
    /// `proxy` 为手动代理地址；`None` 时跟随系统/环境变量。
    pub fn new(
        user: String,
        password: String,
        proxy: Option<&str>,
    ) -> Result<Self, TransportError> {
        let mut builder = Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .user_agent("LifeBoard/1.0")
            // 自己跟随重定向：reqwest 自动跳转会把 Authorization 带到新地址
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
        Ok(Self {
            client,
            user,
            password,
        })
    }

    fn send(
        &self,
        method: &str,
        url: &str,
        body: Option<&[u8]>,
        if_match: Option<&str>,
    ) -> Result<(u16, Vec<u8>, Option<String>), TransportError> {
        let method = Method::from_bytes(method.as_bytes())
            .map_err(|error| TransportError::Protocol(format!("非法方法：{error}")))?;
        let origin = reqwest::Url::parse(url)
            .map_err(|error| TransportError::Protocol(format!("地址无效：{error}")))?;
        let mut current = origin.clone();

        for _ in 0..=MAX_REDIRECTS {
            let mut request = self.client.request(method.clone(), current.clone());
            if can_carry_credentials(&origin, &current) {
                request = request.basic_auth(&self.user, Some(&self.password));
            }
            if let Some(bytes) = body {
                request = request
                    .header(CONTENT_TYPE, "application/octet-stream")
                    .body(bytes.to_vec());
            }
            if let Some(tag) = if_match {
                request = if tag == lifeboard_core::services::sync::CREATE_ONLY {
                    request.header(reqwest::header::IF_NONE_MATCH, "*")
                } else {
                    request.header(IF_MATCH, tag)
                };
            }

            let response = request
                .send()
                .map_err(|error| TransportError::Network(error.to_string()))?;
            let status = response.status();

            if status.is_redirection() {
                if let Some(location) = response.headers().get(LOCATION).and_then(|v| v.to_str().ok())
                {
                    let next = current.join(location).map_err(|error| {
                        TransportError::Protocol(format!("重定向地址无效：{error}"))
                    })?;
                    current = next;
                    continue;
                }
            }

            let etag = response
                .headers()
                .get(ETAG)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let bytes = response
                .bytes()
                .map_err(|error| TransportError::Network(error.to_string()))?
                .to_vec();
            return Ok((status.as_u16(), bytes, etag));
        }

        Err(TransportError::Protocol("重定向次数过多".to_string()))
    }
}

impl SyncTransport for WebdavTransport {
    fn ensure_dir(&self, url: &str) -> Result<(), TransportError> {
        let (status, _, _) = self.send("MKCOL", url, None, None)?;
        match status {
            // 405：目录已存在；301/302：服务端要求带斜杠，视为可用；
            // 403：部分服务端（坚果云/Alist/群晖）对已存在的目录回 403 而非 405，
            // 继续让后续读写暴露真正的权限问题，不在这里把同步挡死
            200 | 201 | 204 | 301 | 302 | 403 | 405 => Ok(()),
            401 => Err(TransportError::Unauthorized),
            other => Err(TransportError::Protocol(format!("创建目录被拒绝（MKCOL {other}）"))),
        }
    }

    fn get(&self, url: &str) -> Result<Option<RemoteObject>, TransportError> {
        let (status, bytes, etag) = self.send("GET", url, None, None)?;
        match status {
            200 | 206 => Ok(Some(RemoteObject { bytes, etag })),
            404 => Ok(None),
            401 => Err(TransportError::Unauthorized),
            other => Err(TransportError::Protocol(format!("GET 返回 {other}"))),
        }
    }

    fn put(
        &self,
        url: &str,
        body: &[u8],
        if_match: Option<&str>,
    ) -> Result<Option<String>, TransportError> {
        let (status, _, etag) = self.send("PUT", url, Some(body), if_match)?;
        match status {
            200 | 201 | 204 => Ok(etag),
            412 => Err(TransportError::PreconditionFailed),
            401 => Err(TransportError::Unauthorized),
            other => Err(TransportError::Protocol(format!("PUT 返回 {other}"))),
        }
    }
}

fn same_origin(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port_or_known_default() == b.port_or_known_default()
}

/// 是否可以把 Basic 凭据带过去。
///
/// 同源自然可以；额外允许「同主机 http → https」的升级重定向（服务端强制 https
/// 很常见，把凭据在这里丢掉会表现为 401/403）。反向降级仍拒绝，避免明文泄露。
fn can_carry_credentials(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    same_origin(a, b)
        || (a.host_str() == b.host_str() && a.scheme() == "http" && b.scheme() == "https")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 同源判断区分主机与端口() {
        let a = reqwest::Url::parse("https://dav.example.com/a").unwrap();
        let b = reqwest::Url::parse("https://dav.example.com/b").unwrap();
        let c = reqwest::Url::parse("https://evil.example.com/a").unwrap();
        let d = reqwest::Url::parse("http://dav.example.com/a").unwrap();
        assert!(same_origin(&a, &b));
        assert!(!same_origin(&a, &c));
        assert!(!same_origin(&a, &d));
    }
}
