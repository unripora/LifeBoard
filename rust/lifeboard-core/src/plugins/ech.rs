//! ECH 网络能力的 UniFFI 窄接口（Android 主用，桌面壳复用同一份 `fluxdo_net`）。
//!
//! 所有协议逻辑（DoH、HTTPS/SVCB、ECH 注入与重试、浏览器指纹、本地 MITM 代理、
//! 每设备 CA 签发）都在 [`fluxdo_net`] 内；本模块只做 JSON 信封、`Core` 缓存与
//! 平台无关的文件落盘，Kotlin 侧不再重复实现任何网络协议。
//!
//! JSON 约定：
//! - 成功：`{"ok":true,"result":{...}}`
//! - 失败：`{"ok":false,"kind":"timeout|connect|dns|tls|invalid|other","message":"..."}`

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use fluxdo_net::NetConfig;
use fluxdo_net::cert::{generate_ca_pem, validate_ca_pem};
use fluxdo_net::core::Core;
use fluxdo_net::ech_dns_policy::EchDnsPolicy;
use fluxdo_net::simple::{self, SimpleRequest, SimpleResponse};
use serde::Deserialize;
use serde_json::{Value, json};
use sha1::Sha1;
use sha2::{Digest, Sha256};

const EGRESS_TIMEOUT_SECS: u64 = 60;
const MAX_REDIRECTS: usize = 10;
const MAX_CACHED_CORES: usize = 8;
const MAX_TIMEOUT_MS: u64 = 180_000;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

fn ok(result: Value) -> String {
    json!({ "ok": true, "result": result }).to_string()
}

fn fail(kind: &str, message: impl Into<String>) -> String {
    json!({ "ok": false, "kind": kind, "message": message.into() }).to_string()
}

fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("lifeboard-ech")
            .build()
            .expect("创建 ECH 网络运行时")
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

fn error_kind(error: &fluxdo_net::NetError) -> &'static str {
    match error.kind() {
        "timeout" | "receive_timeout" | "send_timeout" => "timeout",
        "io" | "proxy" | "h2_reset" | "h2_goaway" | "h2_io" | "h2_protocol" | "h2_local" => {
            "connect"
        }
        "dns" => "dns",
        "certificate" | "tls" => "tls",
        _ => "other",
    }
}

type CoreKey = (String, String, Option<String>);

fn core_for(
    doh_endpoint: &str,
    host: &str,
    ech_query_name: Option<&str>,
) -> Result<Arc<Core>, String> {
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
        webview_mitm: false,
        ..NetConfig::default()
    };
    let core = runtime()
        .block_on(Core::start(config))
        .map_err(|error| format!("ECH 网络核心启动失败：{}", error.diagnostic_message()))?;

    let mut guard = cores.lock().unwrap_or_else(|error| error.into_inner());
    if guard.len() >= MAX_CACHED_CORES {
        for (_, core) in guard.iter() {
            core.signal_stop_listener();
        }
        guard.clear();
    }
    guard.insert(key, core.clone());
    Ok(core)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EchRequestEnvelope {
    method: String,
    url: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    body_base64: Option<String>,
    doh_endpoint: String,
    #[serde(default)]
    ech_query_name: Option<String>,
    timeout_ms: u64,
    #[serde(default)]
    follow: bool,
    #[serde(default)]
    max_bytes: Option<usize>,
}

fn is_hop_by_hop(name: &str) -> bool {
    ["host", "content-length", "connection", "accept-encoding"]
        .iter()
        .any(|item| name.eq_ignore_ascii_case(item))
}

fn send_once(
    core: &Arc<Core>,
    method: &str,
    url: &url::Url,
    headers: &[(String, String)],
    body: Option<Vec<u8>>,
    timeout: Duration,
    max_bytes: usize,
) -> Result<SimpleResponse, String> {
    let client = core.client();
    runtime()
        .block_on(simple::send(
            &client,
            SimpleRequest {
                method: method.to_string(),
                url: url.to_string(),
                headers: headers.to_vec(),
                body,
                connect_timeout: timeout,
                head_timeout: timeout,
                read_timeout: Some(timeout),
                max_body_bytes: max_bytes,
            },
        ))
        .map_err(|error| fail(error_kind(&error), error.diagnostic_message()))
}

/// `ech_http_send(requestJson)`：经 DoH + ECH 指纹出口发送一次 HTTP 请求。
///
/// 请求 JSON：
/// `{method,url,headers:[[k,v]],bodyBase64?,dohEndpoint,echQueryName?,timeoutMs,follow,maxBytes?}`
///
/// 返回结果与失败都使用统一信封；响应头保留重复顺序，响应体以 base64 返回。
#[uniffi::export]
pub fn ech_http_send(request_json: String) -> String {
    let request: EchRequestEnvelope = match serde_json::from_str(&request_json) {
        Ok(value) => value,
        Err(_) => return fail("invalid", "ECH 请求参数格式不正确"),
    };
    let doh_endpoint = request.doh_endpoint.trim();
    if doh_endpoint.is_empty() {
        return fail("invalid", "ECH 网络方案缺少 DoH 地址");
    }
    let parsed = match url::Url::parse(request.url.trim()) {
        Ok(url)
            if url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && url.host_str().is_some() =>
        {
            url
        }
        _ => return fail("invalid", "ECH 仅支持无用户信息的 HTTPS 地址"),
    };
    let host = parsed.host_str().unwrap_or("").to_string();
    if host.is_empty() || host.parse::<std::net::Ipv4Addr>().is_ok() || host.contains(':') {
        return fail("invalid", "ECH 只支持域名目标");
    }
    let body = match request.body_base64.as_deref() {
        Some(encoded) => match base64::engine::general_purpose::STANDARD.decode(encoded) {
            Ok(bytes) => Some(bytes),
            Err(_) => return fail("invalid", "ECH 请求体编码无效"),
        },
        None => None,
    };
    let timeout_ms = request.timeout_ms.clamp(1_000, MAX_TIMEOUT_MS);
    let timeout = Duration::from_millis(timeout_ms);
    let max_bytes = request
        .max_bytes
        .unwrap_or(MAX_RESPONSE_BYTES)
        .clamp(1, MAX_RESPONSE_BYTES);

    let core = match core_for(
        doh_endpoint,
        &host,
        request.ech_query_name.as_deref().map(str::trim).filter(|v| !v.is_empty()),
    ) {
        Ok(core) => core,
        Err(message) => return fail("other", message),
    };

    let mut method = request.method.trim().to_ascii_uppercase();
    if method.is_empty() {
        method = "GET".to_string();
    }
    let mut url = parsed;
    let mut headers: Vec<(String, String)> = request
        .headers
        .into_iter()
        .filter(|(name, _)| !is_hop_by_hop(name))
        .collect();
    let mut body = match method.as_str() {
        "GET" | "HEAD" => None,
        _ => body,
    };

    for hop in 0..=MAX_REDIRECTS {
        let response = match send_once(&core, &method, &url, &headers, body.clone(), timeout, max_bytes) {
            Ok(response) => response,
            Err(envelope) => return envelope,
        };
        let status = response.status;
        let location = response.header("location").map(str::to_string);
        if !request.follow
            || hop == MAX_REDIRECTS
            || !matches!(status, 301 | 302 | 303 | 307 | 308)
            || location.is_none()
        {
            let result = json!({
                "status": response.status,
                "headers": response.headers,
                "bodyBase64": base64::engine::general_purpose::STANDARD.encode(&response.body),
                "truncated": response.truncated,
                "httpVersion": response.http_version,
                "echApplied": response.ech_applied,
                "echAccepted": response.ech_accepted,
                "finalUrl": url.to_string(),
            });
            return ok(result);
        }
        let location = location.unwrap_or_default();
        let next = match url.join(&location) {
            Ok(next) if next.scheme() == "https" && next.username().is_empty() && next.password().is_none() => next,
            _ => return fail("other", "重定向地址无效或不支持"),
        };
        if next.host_str() != url.host_str() {
            headers.retain(|(name, _)| {
                !name.eq_ignore_ascii_case("cookie") && !name.eq_ignore_ascii_case("authorization")
            });
        }
        if status == 303 || ((status == 301 || status == 302) && method != "GET" && method != "HEAD") {
            method = "GET".to_string();
            body = None;
            headers.retain(|(name, _)| !name.eq_ignore_ascii_case("content-type"));
        }
        url = next;
    }
    fail("other", "重定向次数过多")
}

/// `ech_resolve_host`：通过方案 DoH（含可选公共 ECH 入口）解析主机，返回地址条数。
#[uniffi::export]
pub fn ech_resolve_host(
    doh_endpoint: String,
    host: String,
    ech_query_name: Option<String>,
    timeout_ms: u64,
) -> String {
    let doh_endpoint = doh_endpoint.trim().to_string();
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if doh_endpoint.is_empty() {
        return fail("invalid", "ECH 网络方案缺少 DoH 地址");
    }
    if host.is_empty()
        || host.len() > 253
        || !host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'.')
    {
        return fail("invalid", "主机名无效");
    }
    let policy = policy_for(
        &host,
        ech_query_name.as_deref().map(str::trim).filter(|v| !v.is_empty()),
    );
    let timeout = Duration::from_millis(timeout_ms.clamp(1_000, MAX_TIMEOUT_MS));
    let result = runtime().block_on(async move {
        let lookup = async {
            let resolver = fluxdo_net::dns::DnsResolver::shared_with_policy(
                &doh_endpoint, None, false, None, None, policy,
            )
            .await
            .map_err(|error| (error_kind(&error), error.diagnostic_message()))?;
            let result = resolver
                .lookup_host(&host, false)
                .await
                .map_err(|error| (error_kind(&error), error.diagnostic_message()))?;
            Ok::<usize, (&'static str, String)>(result.addrs.len())
        };
        match tokio::time::timeout(timeout, lookup).await {
            Ok(result) => result,
            Err(_) => Err(("timeout", "解析超时".to_string())),
        }
    });
    match result {
        Ok(count) => ok(json!({ "addressCount": count })),
        Err((kind, message)) => fail(kind, message),
    }
}

/// `device_ca_ensure(dataDir)`：读取或生成每设备 CA，返回证书内容、路径与指纹。
///
/// 目录固定在 `<dataDir>/surface-ca/`，私钥文件只写入应用私有目录（不进入共享存储）。
#[uniffi::export]
pub fn device_ca_ensure(data_dir: String) -> String {
    let dir = PathBuf::from(data_dir.trim()).join("surface-ca");
    match ensure_device_ca(&dir) {
        Ok(value) => ok(value),
        Err(message) => fail("other", message),
    }
}

fn ensure_device_ca(dir: &Path) -> Result<Value, String> {
    let cert_path = dir.join("ca.crt");
    let key_path = dir.join("ca.key");
    let mut created = false;
    let (cert_pem, key_pem) = match (
        std::fs::read_to_string(&cert_path),
        std::fs::read_to_string(&key_path),
    ) {
        (Ok(cert), Ok(key)) if validate_ca_pem(&cert, &key).is_ok() => (cert, key),
        _ => {
            let (cert, key) = generate_ca_pem().map_err(|error| error.diagnostic_message())?;
            validate_ca_pem(&cert, &key).map_err(|error| error.diagnostic_message())?;
            std::fs::create_dir_all(dir).map_err(|_| "无法创建证书目录".to_string())?;
            write_private(&key_path, key.as_bytes())?;
            write_private(&cert_path, cert.as_bytes())?;
            created = true;
            (cert, key)
        }
    };
    let der = pem_to_der(&cert_pem).ok_or_else(|| "CA 证书格式不正确".to_string())?;
    let sha1 = hex(&Sha1::digest(&der));
    let sha256 = hex(&Sha256::digest(&der));
    Ok(json!({
        "certPath": cert_path.display().to_string(),
        "keyPath": key_path.display().to_string(),
        "certPem": cert_pem,
        "keyPem": key_pem,
        "sha1": sha1,
        "sha256": sha256,
        "created": created,
    }))
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::write(path, bytes).map_err(|_| format!("无法写入 {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn pem_to_der(pem: &str) -> Option<Vec<u8>> {
    let body: String = pem
        .lines()
        .filter(|line| !line.trim().starts_with("-----"))
        .flat_map(|line| line.chars())
        .filter(|ch| !ch.is_whitespace())
        .collect();
    base64::engine::general_purpose::STANDARD.decode(body).ok()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

struct ProxyEntry {
    endpoint: String,
    ech_query_name: Option<String>,
    domains: Vec<String>,
    port: u16,
    core: Arc<Core>,
}

fn proxies() -> &'static Mutex<HashMap<String, ProxyEntry>> {
    static PROXIES: OnceLock<Mutex<HashMap<String, ProxyEntry>>> = OnceLock::new();
    PROXIES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// `ech_proxy_start`：为沉浸页启动本地 ECH MITM 回环代理，返回监听端口。
///
/// 同一 `dataDir` 至多一个监听；配置变化时先停旧实例再起新实例。
#[uniffi::export]
pub fn ech_proxy_start(
    data_dir: String,
    doh_endpoint: String,
    ech_query_name: Option<String>,
    domains: Vec<String>,
    ca_cert_pem: String,
    ca_key_pem: String,
) -> String {
    let doh_endpoint = doh_endpoint.trim().to_string();
    if doh_endpoint.is_empty() {
        return fail("invalid", "ECH 网络方案缺少 DoH 地址");
    }
    if validate_ca_pem(&ca_cert_pem, &ca_key_pem).is_err() {
        return fail("invalid", "本地 CA 证书无效");
    }
    let ech_query_name = ech_query_name
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let mut guard = proxies().lock().unwrap_or_else(|error| error.into_inner());
    if let Some(existing) = guard.get(&data_dir) {
        if existing.endpoint == doh_endpoint
            && existing.ech_query_name == ech_query_name
            && existing.domains == domains
        {
            return ok(json!({ "port": existing.port }));
        }
    }
    if let Some(old) = guard.remove(&data_dir) {
        old.core.signal_stop_listener();
    }
    // 持久化浏览器指纹模板、TLS 会话票据与 H3 缓存：关闭沉浸页会重建 Core，
    // 不落盘的话每次重进都会从内置预设重新校准指纹（与 WebView 版本不一致会被
    // Cloudflare 反复挑战）并重新做全部 TLS 握手。
    let cache_dir = Path::new(&data_dir);
    let _ = std::fs::create_dir_all(cache_dir);
    let fingerprint_cache_path = cache_dir.join("fingerprint.json");
    let http3_cache_path = cache_dir.join("http3-cache.json");
    let tls_session_cache_path = cache_dir.join("tls-sessions.bin");
    let ticket_key = base64::engine::general_purpose::STANDARD
        .encode(Sha256::digest(ca_key_pem.as_bytes()));
    let config = NetConfig {
        enable_doh: true,
        doh_server: Some(doh_endpoint.clone()),
        ech_dns_policy: EchDnsPolicy {
            enabled: true,
            custom_domains: domains.clone(),
            public_query_name: ech_query_name.clone(),
        }
        .normalized(),
        timeout_secs: EGRESS_TIMEOUT_SECS,
        webview_mitm: true,
        fingerprint_cache_path: Some(fingerprint_cache_path.to_string_lossy().into_owned()),
        http3_cache_path: Some(http3_cache_path.to_string_lossy().into_owned()),
        tls_session_cache_path: Some(tls_session_cache_path.to_string_lossy().into_owned()),
        tls_session_cache_key: Some(ticket_key),
        ca_cert_pem: Some(ca_cert_pem),
        ca_key_pem: Some(ca_key_pem),
        ..NetConfig::default()
    };
    let core = match runtime().block_on(Core::start(config)) {
        Ok(core) => core,
        Err(error) => return fail("other", format!("ECH 代理启动失败：{}", error.diagnostic_message())),
    };
    let Some(port) = core.port() else {
        core.signal_stop_listener();
        return fail("other", "ECH 代理未监听本地端口");
    };
    guard.insert(
        data_dir,
        ProxyEntry {
            endpoint: doh_endpoint,
            ech_query_name,
            domains,
            port,
            core,
        },
    );
    ok(json!({ "port": port }))
}

/// `ech_proxy_stop`：停止并释放该数据目录对应的本地代理。
#[uniffi::export]
pub fn ech_proxy_stop(data_dir: String) -> String {
    let mut guard = proxies().lock().unwrap_or_else(|error| error.into_inner());
    if let Some(entry) = guard.remove(&data_dir) {
        entry.core.signal_stop_listener();
    }
    ok(json!({}))
}

/// `ech_proxy_verify_webview_leaf(data_dir, der_base64, host)`：校验 WebView 报告的
/// 叶子证书是否由该数据目录当前运行的本地 MITM 代理 CA 签发且主机名匹配。
///
/// 仅在本地代理运行中且启用 MITM 时可能返回 true；未运行、参数非法或校验不通过
/// 一律返回 false，宿主据此决定是否放行该证书错误。
#[uniffi::export]
pub fn ech_proxy_verify_webview_leaf(data_dir: String, der_base64: String, host: String) -> bool {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 || der_base64.len() > 90_000 {
        return false;
    }
    let Ok(der) = base64::engine::general_purpose::STANDARD.decode(der_base64.trim()) else {
        return false;
    };
    if der.is_empty() || der.len() > 65536 {
        return false;
    }
    let guard = proxies().lock().unwrap_or_else(|error| error.into_inner());
    let Some(entry) = guard.get(&data_dir) else {
        return false;
    };
    entry.core.verify_webview_leaf(&der, &host)
}

#[cfg(test)]
#[path = "ech_tests.rs"]
mod tests;
