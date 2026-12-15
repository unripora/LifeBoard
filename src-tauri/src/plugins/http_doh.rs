//! 按请求启用 Cloudflare JSON DoH。DNS 客户端不接收插件会话、头、路径或私有 CA。
use super::http_codec::host_allowed;
use reqwest::blocking::{Client, RequestBuilder};
use reqwest::{redirect::Policy, Url};
use serde_json::Value;
use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

const ENDPOINT: &str = "https://cloudflare-dns.com/dns-query";
const MAX_DNS_BYTES: usize = 64 * 1024;

#[derive(Debug, PartialEq)]
pub(super) enum Mode<'a> {
    Normal,
    Proxy,
    Cloudflare(&'a str),
}

impl<'a> Mode<'a> {
    pub(super) fn select(
        option: Option<&Value>,
        url: &'a Url,
        allowed: &[String],
        has_proxy: bool,
    ) -> Result<Self, String> {
        let Some(value) = option else { return Ok(Self::Normal) };
        if value.as_str() != Some("cloudflare") {
            return Err("不支持的 doh 选项".into());
        }
        let host = url.domain().ok_or("DoH 需要域名")?;
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            return Err("DoH 仅支持无用户信息的 HTTPS 地址".into());
        }
        if !host_allowed(host, allowed) {
            return Err("DoH 目标域名不在 httpAllowlist 内".into());
        }
        Ok(if has_proxy { Self::Proxy } else { Self::Cloudflare(host) })
    }

    pub(super) fn annotate(&self, result: &mut Value) {
        match self {
            Self::Normal => (),
            Self::Proxy => result["dnsMode"] = "proxy".into(),
            Self::Cloudflare(_) => result["dnsMode"] = "cloudflare".into(),
        }
    }
}

fn query(client: &Client, host: &str, kind: &str) -> RequestBuilder {
    query_at(client, &Endpoint::default(), host, kind)
}

fn query_at(client: &Client, endpoint: &Endpoint, host: &str, kind: &str) -> RequestBuilder {
    client.get(endpoint.url.clone())
        .query(&[("name", host), ("type", kind)])
        .header(reqwest::header::ACCEPT, "application/dns-json")
}

struct Endpoint {
    url: reqwest::Url,
}

impl Endpoint {
    fn default() -> Self {
        Self {
            url: reqwest::Url::parse(ENDPOINT).expect("Cloudflare DoH 地址"),
        }
    }

    fn custom(raw: Option<&str>) -> Result<Self, String> {
        let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
            return Ok(Self::default());
        };
        if raw.len() > 2048 {
            return Err("DoH 地址过长".into());
        }
        let url = reqwest::Url::parse(raw).map_err(|_| "DoH 地址格式不正确")?;
        if url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.host_str().is_none()
        {
            return Err("DoH 地址必须为 HTTPS 且不能包含用户信息".into());
        }
        Ok(Self { url })
    }
}

fn parse(bytes: &[u8], record_type: u64) -> Result<Vec<SocketAddr>, String> {
    let json: Value = serde_json::from_slice(bytes).map_err(|_| "DoH 响应不是有效 JSON")?;
    if json["Status"].as_u64() != Some(0) || json["TC"] == true {
        return Err("DoH 返回错误或响应被截断".into());
    }
    let mut result = Vec::new();
    for row in json["Answer"].as_array().into_iter().flatten() {
        if row["type"].as_u64() != Some(record_type) { continue; }
        let Some(ip) = row["data"].as_str().and_then(|s| s.parse::<IpAddr>().ok()) else {continue};
        let usable = match (record_type, ip) {
            (1, IpAddr::V4(addr)) => !addr.is_private() && !addr.is_link_local() && !addr.is_broadcast(),
            (28, IpAddr::V6(addr)) => !addr.is_unique_local() && !addr.is_unicast_link_local() && addr.to_ipv4_mapped().is_none(),
            _ => false,
        };
        if !usable || ip.is_unspecified() || ip.is_loopback() || ip.is_multicast() { continue; }
        // 端口 0 由 reqwest 按原 URL 补全，TLS 和 Host 也继续使用原域名。
        let addr = SocketAddr::new(ip, 0);
        if !result.contains(&addr) { result.push(addr); }
    }
    Ok(result)
}

fn lookup(mut fetch: impl FnMut(&str) -> Result<Vec<u8>, String>) -> Result<Vec<SocketAddr>, String> {
    let mut addresses = Vec::new();
    let mut failure = None;
    for (kind, code) in [("A", 1), ("AAAA", 28)] {
        match fetch(kind).and_then(|body| parse(&body, code)) {
            Ok(family) => addresses.extend(family),
            Err(error) => failure = Some(error),
        }
    }
    if addresses.is_empty() {
        return Err(failure.unwrap_or_else(|| "DoH 未返回有效的 A 或 AAAA 地址".into()));
    }
    Ok(addresses)
}

/// 两次查询与业务请求共用总预算。每个地址族最多分配四分之一，避免单栈故障耗尽预算。
pub(crate) fn resolve(host: &str, budget: Duration) -> Result<(Vec<SocketAddr>, Duration), String> {
    resolve_with_endpoint(host, budget, None)
}

pub(crate) fn resolve_with_endpoint(
    host: &str,
    budget: Duration,
    endpoint: Option<&str>,
) -> Result<(Vec<SocketAddr>, Duration), String> {
    let endpoint = Endpoint::custom(endpoint)?;
    let start = Instant::now();
    let client = Client::builder().no_proxy().redirect(Policy::none())
        .timeout((budget / 4).min(Duration::from_secs(3)))
        .build().map_err(|_| "DoH 客户端创建失败")?;
    let addresses = lookup(|kind| {
        let response = query_at(&client, &endpoint, host, kind)
            .send()
            .map_err(|_| "DoH 请求失败")?;
        if !response.status().is_success() {
            return Err(format!("DoH HTTP {}", response.status().as_u16()));
        }
        super::web::read_body_capped(response, MAX_DNS_BYTES).map_err(|_| "DoH 响应过大或读取失败".into())
    })?;
    let remaining = budget.checked_sub(start.elapsed()).filter(|d| !d.is_zero()).ok_or("DoH 请求超时")?;
    Ok((addresses, remaining))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn 仅显式启用时返回实际模式且优先代理() {
        let url = Url::parse("https://a.example.org:8443/p?q=1").unwrap();
        let rules = vec!["*.example.org".to_string()];
        for proxy in [true, false] {
            let mut result = json!({});
            Mode::select(None, &url, &[], proxy).unwrap().annotate(&mut result);
            assert_eq!(result, json!({}));
            let mode = Mode::select(Some(&json!("cloudflare")), &url, &rules, proxy).unwrap();
            assert_eq!(mode, if proxy {Mode::Proxy} else {Mode::Cloudflare("a.example.org")});
            mode.annotate(&mut result);
            assert_eq!(result["dnsMode"], if proxy {"proxy"} else {"cloudflare"});
        }
    }

    #[test]
    fn 拒绝越权域名错误选项明文地址和用户信息() {
        let options = json!("cloudflare");
        let rules = vec!["example.org".to_string(), "127.0.0.1".to_string()];
        for raw in ["http://example.org", "https://u:p@example.org/", "https://127.0.0.1", "https://example.org.invalid"] {
            let url = Url::parse(raw).unwrap();
            for proxy in [true, false] {
                assert!(Mode::select(Some(&options), &url, &rules, proxy).is_err());
            }
        }
        let url = Url::parse("https://example.org").unwrap();
        assert!(Mode::select(Some(&options), &url, &[], false).is_err());
        for invalid in [json!(true), json!(null), json!("other")] {
            assert!(Mode::select(Some(&invalid), &url, &rules, false).is_err());
        }
    }

    #[test]
    fn 解析请求只携带原域名和类型() {
        let client = Client::builder().no_proxy().build().unwrap();
        let url = Url::parse("https://example.org:8443/profile?user=alice#page").unwrap();
        for kind in ["A", "AAAA"] {
            let request = query(&client, url.domain().unwrap(), kind).build().unwrap();
            assert_eq!(request.url().as_str(), format!("{ENDPOINT}?name=example.org&type={kind}"));
            assert_eq!(request.headers()["accept"], "application/dns-json");
            assert_eq!(request.headers().len(), 1);
            assert!(request.body().is_none());
        }
    }

    #[test]
    fn 双栈去重过滤错误记录并保留原端口语义() {
        let mut requested = Vec::new();
        let addresses = lookup(|kind| {
            requested.push(kind.to_string());
            Ok(json!({"Status":0,"Answer":[
                {"type":5,"data":"alias.example.org"}, {"type":1,"data":"192.0.2.1"},
                {"type":1,"data":"192.0.2.1"}, {"type":1,"data":"invalid"},
                {"type":28,"data":"192.0.2.2"}, {"type":28,"data":"2001:db8::1"}
            ]}).to_string().into_bytes())
        }).unwrap();
        assert_eq!(requested, ["A", "AAAA"]);
        assert_eq!(addresses, ["192.0.2.1:0".parse::<SocketAddr>().unwrap(), "[2001:db8::1]:0".parse().unwrap()]);
    }

    #[test]
    fn 单栈成功可用双栈失败直接报错() {
        let addresses = lookup(|kind| match kind {
            "A" => Err("不可用".into()),
            _ => Ok(br#"{"Status":0,"Answer":[{"type":28,"data":"2001:db8::1"}]}"#.to_vec()),
        }).unwrap();
        assert_eq!(addresses.len(), 1);
        assert!(addresses[0].is_ipv6());
        assert!(lookup(|_| Err("超时".into())).is_err());
        for data in ["bad", "{}", r#"{"Status":0}"#, r#"{"Status":3,"Answer":[{"type":1,"data":"192.0.2.1"}]}"#, r#"{"Status":0,"TC":true,"Answer":[{"type":1,"data":"192.0.2.1"}]}"#] {
            assert!(lookup(|_| Ok(data.as_bytes().to_vec())).is_err());
        }
    }
}
