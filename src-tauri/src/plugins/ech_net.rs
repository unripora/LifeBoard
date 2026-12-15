//! 插件 HTTP 的 DoH + ECH 出口：复用移植自 FluxDO 的 `fluxdo_net` 网络核心。
//!
//! 只做三件事：按（DoH 端点, 目标主机）缓存 `Core`、把宿主请求交给
//! [`fluxdo_net::simple`]、手工跟随重定向。Cookie 会话与结果 JSON 仍由 `http.rs` 负责。

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use fluxdo_net::NetConfig;
use fluxdo_net::core::Core;
use fluxdo_net::ech_dns_policy::EchDnsPolicy;
use fluxdo_net::simple::{self, SimpleRequest, SimpleResponse};

/// 与 reqwest 默认的 `Policy::limited(10)` 对齐。
const MAX_REDIRECTS: usize = 10;
/// `EgressConnector` 的兜底超时（秒）。单次请求的实际时限由 `send` 入参约束，
/// 这里只保证 DNS/选址等内部步骤不会无限悬挂。
const EGRESS_TIMEOUT_SECS: u64 = 60;
/// 缓存上限：超出一个插件的合理站点数就整体重建，避免长期驻留过多监听端口。
const MAX_CACHED_CORES: usize = 8;

/// 一次 ECH 请求。
pub(crate) struct EchRequest<'a> {
    pub method: &'a str,
    pub url: &'a reqwest::Url,
    /// 已包含会话头与插件头；hop-by-hop 头在这里再过滤一次
    pub headers: &'a BTreeMap<String, String>,
    pub body: Option<&'a str>,
    pub doh_endpoint: &'a str,
    /// 用于公共 ECH 入口替换的目标主机
    pub host: &'a str,
    /// 方案配置的公共 ECH 入口查询名；None 表示查询目标域名自身。
    pub ech_query_name: Option<&'a str>,
    pub timeout: Duration,
    pub follow: bool,
    pub max_bytes: usize,
}

/// ECH 出口的失败：`kind` 与普通路径 `classify_error` 使用同一套取值
/// （`timeout` / `connect` / `dns` / `other`），供 `ctx.http.lastError` 判别。
pub(crate) struct EchError {
    pub kind: &'static str,
    pub message: String,
}

impl EchError {
    fn other(message: impl Into<String>) -> Self {
        Self {
            kind: "other",
            message: message.into(),
        }
    }

    fn net(error: fluxdo_net::NetError) -> Self {
        let kind = match error.kind() {
            "timeout" | "receive_timeout" | "send_timeout" => "timeout",
            "io" | "proxy" | "h2_reset" | "h2_goaway" | "h2_io" | "h2_protocol" | "h2_local" => {
                "connect"
            }
            "dns" => "dns",
            _ => "other",
        };
        Self {
            kind,
            message: error.diagnostic_message(),
        }
    }
}

/// 发送一次请求，必要时手工跟随重定向，返回最后一跳的响应。
pub(crate) fn send(request: EchRequest<'_>) -> Result<SimpleResponse, EchError> {
    let mut method = request.method.to_ascii_uppercase();
    let mut url = request.url.clone();
    let mut body = match (method.as_str(), request.body) {
        ("GET" | "HEAD", _) | (_, None) => None,
        (_, Some(text)) => Some(text.as_bytes().to_vec()),
    };
    let mut headers: Vec<(String, String)> = request
        .headers
        .iter()
        .filter(|(name, _)| !is_hop_by_hop(name))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();

    let core = core_for(request.doh_endpoint, request.host, request.ech_query_name).map_err(EchError::other)?;
    let client = core.client();
    for hop in 0..=MAX_REDIRECTS {
        let response = runtime()
            .block_on(simple::send(
                &client,
                SimpleRequest {
                    method: method.clone(),
                    url: url.to_string(),
                    headers: headers.clone(),
                    body: body.clone(),
                    connect_timeout: request.timeout,
                    head_timeout: request.timeout,
                    read_timeout: Some(request.timeout),
                    max_body_bytes: request.max_bytes,
                },
            ))
            .map_err(EchError::net)?;
        if !request.follow
            || hop == MAX_REDIRECTS
            || !matches!(response.status, 301 | 302 | 303 | 307 | 308)
        {
            return Ok(response);
        }
        let Some(location) = response.header("location") else {
            return Ok(response);
        };
        let next = url
            .join(location)
            .map_err(|_| EchError::other("重定向地址无效"))?;
        if next.scheme() != "http" && next.scheme() != "https" {
            return Err(EchError::other("重定向到不支持的协议"));
        }
        // 跨站跳转丢弃 Cookie 与 Authorization，避免凭据随跳转外泄。
        if next.host_str() != url.host_str() {
            headers.retain(|(name, _)| {
                !name.eq_ignore_ascii_case("cookie") && !name.eq_ignore_ascii_case("authorization")
            });
        }
        // 301/302/303 对非 GET/HEAD 一律降级为 GET 并丢弃请求体，与浏览器一致。
        if response.status == 303
            || ((response.status == 301 || response.status == 302)
                && method != "GET"
                && method != "HEAD")
        {
            method = "GET".to_string();
            body = None;
            headers.retain(|(name, _)| !name.eq_ignore_ascii_case("content-type"));
        }
        url = next;
    }
    unreachable!("每轮重定向都在 `hop == MAX_REDIRECTS` 时返回")
}

fn is_hop_by_hop(name: &str) -> bool {
    ["host", "content-length", "connection"]
        .iter()
        .any(|item| name.eq_ignore_ascii_case(item))
}

/// 插件 ECH 请求与沉浸页 MITM 代理共用的异步运行时。
pub(crate) fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("plugin-ech")
            .build()
            .expect("创建插件 ECH 网络运行时不依赖外部环境")
    })
}

/// 诊断用：通过方案配置的 DoH + 公共 ECH 入口解析主机，返回地址条数。
pub(crate) fn resolve_host(
    doh_endpoint: &str,
    host: &str,
    ech_query_name: Option<&str>,
) -> Result<usize, String> {
    let policy = policy_for(host, ech_query_name);
    runtime()
        .block_on(async move {
            let resolver = fluxdo_net::dns::DnsResolver::shared_with_policy(
                doh_endpoint, None, false, None, None, policy,
            )
            .await
            .map_err(|error| error.diagnostic_message())?;
            let result = resolver
                .lookup_host(host, false)
                .await
                .map_err(|error| error.diagnostic_message())?;
            Ok(result.addrs.len())
        })
}

fn policy_for(host: &str, ech_query_name: Option<&str>) -> EchDnsPolicy {
    EchDnsPolicy {
        enabled: true,
        custom_domains: vec![host.to_string()],
        public_query_name: ech_query_name.map(str::to_string),
    }
    .normalized()
}

/// 取（必要时创建）对应 DoH 端点与目标主机的网络核心。
///
/// `Core` 每次配置变化整体重建，所以缓存键必须包含所有会进入 `NetConfig` 的取值：
/// DoH 端点、目标主机（决定 `custom_domains`）与公共 ECH 入口查询名。
fn core_for(
    doh_endpoint: &str,
    host: &str,
    ech_query_name: Option<&str>,
) -> Result<Arc<Core>, String> {
    type CoreKey = (String, String, Option<String>);
    static CORES: OnceLock<Mutex<BTreeMap<CoreKey, Arc<Core>>>> = OnceLock::new();
    let cores = CORES.get_or_init(|| Mutex::new(BTreeMap::new()));
    let key = (
        doh_endpoint.to_string(),
        host.to_string(),
        ech_query_name.map(str::to_string),
    );
    if let Some(core) = cores
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(&key)
    {
        return Ok(core.clone());
    }

    let config = NetConfig {
        enable_doh: true,
        doh_server: Some(doh_endpoint.to_string()),
        ech_dns_policy: policy_for(host, ech_query_name),
        timeout_secs: EGRESS_TIMEOUT_SECS,
        // WebView MITM 与宿主代理不走这条路径（见 B5）；这里始终直连 + DoH + ECH。
        webview_mitm: false,
        ..NetConfig::default()
    };
    let core = runtime()
        .block_on(Core::start(config))
        .map_err(|error| format!("ECH 网络核心启动失败：{}", error.diagnostic_message()))?;

    let mut guard = cores.lock().unwrap_or_else(|error| error.into_inner());
    if guard.len() >= MAX_CACHED_CORES {
        // 先通知旧实例停止监听，避免端口与线程随缓存淘汰泄漏。
        for (_, core) in guard.iter() {
            core.signal_stop_listener();
        }
        guard.clear();
    }
    guard.insert(key, core.clone());
    Ok(core)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hop_by_hop_headers_are_filtered_case_insensitively() {
        assert!(is_hop_by_hop("Host"));
        assert!(is_hop_by_hop("content-length"));
        assert!(!is_hop_by_hop("cookie"));
        assert!(!is_hop_by_hop("authorization"));
    }
}
