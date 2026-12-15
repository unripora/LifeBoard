//! 可配置的公共 ECH 入口策略。

use serde::{Deserialize, Serialize};

pub const CLOUDFLARE_ECH_QUERY_NAME: &str = "cloudflare-ech.com";
/// LifeBoard 移植版：不内置任何站点域名；公共 ECH 入口覆盖范围与查询名都由方案配置提供。
const BUILTIN_DOMAINS: [&str; 0] = [];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EchDnsPolicy {
    #[serde(default = "enabled_by_default")]
    pub enabled: bool,
    /// 走公共 ECH 入口的域名范围（后缀匹配）。
    #[serde(default)]
    pub custom_domains: Vec<String>,
    /// 公共 ECH 入口的查询域名；为空表示查询目标域名自身的 HTTPS/A 记录。
    /// 只对 `custom_domains` 覆盖的域名生效，真实域名的 SNI 与证书校验不变。
    #[serde(default)]
    pub public_query_name: Option<String>,
}

fn enabled_by_default() -> bool {
    true
}

impl Default for EchDnsPolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            custom_domains: Vec::new(),
            public_query_name: None,
        }
    }
}

fn covers(domain: &str, host: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

fn valid_host(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && !host.bytes().all(|c| c.is_ascii_digit() || c == b'.')
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label.as_bytes()[0].is_ascii_alphanumeric()
                && label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}

impl EchDnsPolicy {
    pub fn normalized(mut self) -> Self {
        let mut domains = Vec::new();
        for value in self.custom_domains {
            let value = value.trim();
            let host = value
                .strip_suffix('.')
                .unwrap_or(value)
                .to_ascii_lowercase();
            if valid_host(&host)
                && !BUILTIN_DOMAINS.iter().any(|domain| covers(domain, &host))
                && !domains.contains(&host)
            {
                domains.push(host);
            }
        }
        self.custom_domains = domains;
        self.public_query_name = self.public_query_name.and_then(|value| {
            let value = value.trim();
            let host = value
                .strip_suffix('.')
                .unwrap_or(value)
                .to_ascii_lowercase();
            valid_host(&host).then_some(host)
        });
        self
    }

    pub fn query_name<'a>(&'a self, domain: &'a str) -> &'a str {
        if !self.enabled {
            return domain;
        }
        let Some(query) = self.public_query_name.as_deref() else {
            return domain;
        };
        let host = domain
            .strip_suffix('.')
            .unwrap_or(domain)
            .to_ascii_lowercase();
        if BUILTIN_DOMAINS.iter().any(|suffix| covers(suffix, &host))
            || self
                .custom_domains
                .iter()
                .any(|suffix| covers(suffix, &host))
        {
            query
        } else {
            domain
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_domains_include_subdomains_and_switch_disables_all_rules() {
        let mut policy = EchDnsPolicy {
            enabled: true,
            custom_domains: vec![
                " Example.COM. ".into(),
                "bad/path.com".into(),
                "127.0.0.1".into(),
                "cdn.example.com".into(),
            ],
            public_query_name: Some(" Public.Example. ".into()),
        }
        .normalized();
        assert_eq!(policy.custom_domains, vec!["example.com", "cdn.example.com"]);
        assert_eq!(policy.public_query_name.as_deref(), Some("public.example"));
        assert_eq!(
            policy.query_name("CDN.EXAMPLE.COM."),
            "public.example"
        );
        assert_eq!(policy.query_name("notexample.com"), "notexample.com");
        assert_eq!(
            policy.query_name("example.com.evil.net"),
            "example.com.evil.net"
        );
        policy.enabled = false;
        for host in ["example.com", "cdn.example.com", "cdn.example.org"] {
            assert_eq!(policy.query_name(host), host);
        }
        assert_eq!(policy.custom_domains, vec!["example.com", "cdn.example.com"]);

        // 未配置公共 ECH 入口时查询目标域名自身；非法入口名被丢弃。
        let empty = EchDnsPolicy {
            custom_domains: vec!["example.com".into()],
            public_query_name: Some("not a host".into()),
            ..Default::default()
        }
        .normalized();
        assert_eq!(empty.public_query_name, None);
        for host in ["linux.do", "cdn.ldstatic.com", "example.com"] {
            assert_eq!(empty.query_name(host), host);
        }
    }
}
