//! 代理的纯策略判定：域名白名单、来源 IP、CORS 与 URL 校验。
//!
//! 与 Kotlin `SharedPluginWebBackend.isHostAllowed` / `PluginProxyServer.isIpAllowed`
//! 同一套规则，确保「桥里拦、端口里放」不会发生。

/// 沙箱 iframe 的 origin 是字面量 `null`；两个自定义 scheme 对应桌面/安卓壳。
pub const ALLOWED_ORIGINS: [&str; 3] = [
    "null",
    "lifeboard://app",
    "https://appassets.lifeboard.local",
];

/// `example.com` 精确匹配；`*.example.com` 只匹配子域（不含裸域）。
pub fn is_host_allowed(host: &str, allowlist: &[String]) -> bool {
    let target = host.to_lowercase();
    allowlist.iter().any(|entry| {
        let rule = entry.trim().to_lowercase();
        if let Some(suffix) = rule.strip_prefix("*.") {
            let tail = format!(".{suffix}");
            target.ends_with(&tail)
        } else {
            !rule.is_empty() && target == rule
        }
    })
}

/// 来源 IP 白名单只对 0.0.0.0 生效；绑本机时来源只可能是回环。
pub fn is_ip_allowed(remote: &str, bound_host: &str, allowlist: &[String]) -> bool {
    if bound_host != REMOTE_HOST {
        return true;
    }
    if allowlist.is_empty() {
        return true;
    }
    allowlist.iter().any(|entry| entry.trim() == remote)
}

/// 允许回显哪些 Origin（其余不回 CORS 头，浏览器会自行拒绝）。
pub fn allowed_origin(origin: Option<&str>) -> Option<String> {
    let origin = origin?;
    if ALLOWED_ORIGINS.contains(&origin) {
        Some(origin.to_string())
    } else {
        None
    }
}

/// 解析外链，只接受 http/https 且有 host。
///
/// 不引入完整 URL 解析库：这里只做安全边界需要的三件事——scheme、host、
/// 去掉 userinfo/端口。更复杂的合法性交给后端 HTTP 客户端。
pub fn parse_http_target(url: &str) -> Option<(String, String)> {
    let lower = url.to_lowercase();
    let (scheme, rest) = if let Some(rest) = lower.strip_prefix("https://") {
        ("https", rest)
    } else if let Some(rest) = lower.strip_prefix("http://") {
        ("http", rest)
    } else {
        return None;
    };
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = host_port
        .rsplit_once(':')
        .map(|(host, _port)| host)
        .unwrap_or(host_port);
    if host.is_empty() {
        return None;
    }
    Some((scheme.to_string(), host.to_string()))
}

/// 只接受域名或 `*.域名`；拒绝带 scheme/路径/空白的条目。
pub fn normalize_allowlist_entry(raw: &str) -> Option<String> {
    let value = raw.trim().to_lowercase();
    if value.is_empty() || value.contains(char::is_whitespace) {
        return None;
    }
    let domain = value.strip_prefix("*.").unwrap_or(&value);
    if domain.is_empty() || domain.contains('/') || domain.contains('\\') || domain.contains(':') {
        return None;
    }
    if domain.starts_with('.') || domain.ends_with('.') {
        return None;
    }
    Some(value)
}

/// 去空白、去空串并按原顺序去重（IP 白名单）。
pub fn normalize_ips(entries: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for entry in entries {
        let value = entry.trim();
        if !value.is_empty() && !out.iter().any(|item: &String| item == value) {
            out.push(value.to_string());
        }
    }
    out
}

use super::types::REMOTE_HOST;
