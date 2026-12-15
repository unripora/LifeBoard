//! 插件 HTTP 的出站模式选择。
//!
//! ECH 模式把实际出站交给 [`super::ech_net`]（移植自 FluxDO 的 DoH + ECH +
//! BoringSSL 指纹实现）；本文件只负责按插件选项与网络方案决定模式，并输出
//! `dnsMode` 诊断字段。

use super::http_codec::host_allowed;
use reqwest::Url;
use serde_json::Value;

#[derive(Debug, PartialEq)]
pub(super) enum Mode<'a> {
    Normal,
    Proxy,
    Ech(&'a str),
}

impl<'a> Mode<'a> {
    pub(super) fn select(
        option: Option<&Value>,
        url: &'a Url,
        allowed: &[String],
        has_proxy: bool,
    ) -> Result<Self, String> {
        let Some(value) = option else { return Ok(Self::Normal) };
        if value.as_str() != Some("ech") {
            return Err("不支持的 doh 选项".into());
        }
        let host = url.domain().ok_or("ECH 需要域名")?;
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            return Err("ECH 仅支持无用户信息的 HTTPS 地址".into());
        }
        if !host_allowed(host, allowed) {
            return Err("ECH 目标域名不在 httpAllowlist 内".into());
        }
        Ok(if has_proxy { Self::Proxy } else { Self::Ech(host) })
    }

    pub(super) fn annotate(&self, result: &mut Value) {
        match self {
            Self::Normal => (),
            Self::Proxy => result["dnsMode"] = "proxy".into(),
            Self::Ech(_) => result["dnsMode"] = "ech".into(),
        }
    }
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
            let mode = Mode::select(Some(&json!("ech")), &url, &rules, proxy).unwrap();
            assert_eq!(mode, if proxy { Mode::Proxy } else { Mode::Ech("a.example.org") });
            mode.annotate(&mut result);
            assert_eq!(result["dnsMode"], if proxy { "proxy" } else { "ech" });
        }
    }

    #[test]
    fn 拒绝越权域名错误选项明文地址和用户信息() {
        let options = json!("ech");
        let rules = vec!["example.org".to_string(), "127.0.0.1".to_string()];
        for raw in ["http://example.org", "https://u:p@example.org/", "https://127.0.0.1", "https://example.org.invalid"] {
            let url = Url::parse(raw).unwrap();
            for proxy in [true, false] {
                assert!(Mode::select(Some(&options), &url, &rules, proxy).is_err());
            }
        }
        let url = Url::parse("https://example.org").unwrap();
        assert!(Mode::select(Some(&options), &url, &[], false).is_err());
        for invalid in [json!(true), json!(null), json!("cloudflare"), json!("other")] {
            assert!(Mode::select(Some(&invalid), &url, &rules, false).is_err());
        }
    }
}
