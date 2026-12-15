//! Windows 沉浸页的 ECH MITM 本地回环代理。
//!
//! 直接复用 [`fluxdo_net`] 的本地监听：浏览器把 `CONNECT` 交给它之后，
//! 在 TLS 层按浏览器 ClientHello 复刻指纹、按 DoH 的 HTTPS 记录注入 ECH 重新出站，
//! 应用层字节原样转发，因此 WebView 侧仍是端到端 HTTP/2；CF 人机验证域走隧道直连。
//!
//! 每个浏览器数据目录至多一个监听；方案（DoH 端点 / 公共 ECH 入口 / ECH 域名）变化时
//! 先停旧实例再起新实例，端口由系统分配。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use fluxdo_net::core::Core;
use fluxdo_net::ech_dns_policy::EchDnsPolicy;
use fluxdo_net::NetConfig;

use crate::surface_ca::DeviceCa;

/// `EgressConnector` 的兜底超时（秒）；浏览器请求的时限仍由页面自己控制。
const EGRESS_TIMEOUT_SECS: u64 = 60;

/// 决定是否需要重建核心的配置快照。
#[derive(Clone, Debug, PartialEq, Eq)]
struct ProxyKey {
    endpoint: String,
    ech_query_name: Option<String>,
    domains: Vec<String>,
}

struct Entry {
    port: u16,
    key: ProxyKey,
    core: Arc<Core>,
}

static PROXIES: OnceLock<Mutex<HashMap<PathBuf, Arc<Entry>>>> = OnceLock::new();

/// 为某个浏览器数据目录准备（或复用）ECH 代理，返回监听端口。
///
/// `domains` 是允许走 ECH 的站点（来自插件 manifest 的 `httpAllowlist`）；
/// 为空时不做任何 ECH 替换，调用方应提前拒绝。
pub(crate) fn ensure(
    data_dir: &Path,
    endpoint: &str,
    ech_query_name: Option<&str>,
    domains: &[String],
    ca: &DeviceCa,
) -> Result<u16, String> {
    let key = ProxyKey {
        endpoint: endpoint.trim().to_string(),
        ech_query_name: ech_query_name.map(str::to_string),
        domains: domains.to_vec(),
    };
    let proxies = PROXIES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = proxies.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(entry) = guard.get(data_dir) {
        if entry.key == key {
            return Ok(entry.port);
        }
    }
    if let Some(old) = guard.remove(data_dir) {
        stop(&old);
    }
    let entry = Arc::new(start(&key, ca)?);
    let port = entry.port;
    guard.insert(data_dir.to_path_buf(), entry);
    Ok(port)
}

/// 浏览器环境销毁或重建时释放对应数据目录的监听。
pub(crate) fn release(data_dir: &Path) {
    let proxies = PROXIES.get_or_init(|| Mutex::new(HashMap::new()));
    let entry = proxies
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .remove(data_dir);
    if let Some(entry) = entry {
        stop(&entry);
    }
}

fn stop(entry: &Entry) {
    crate::log_line(&format!("surface-ech: 释放监听 port={}", entry.port));
    // 监听任务持有 Listener 的克隆，通知停止即可退出；端口由系统回收。
    entry.core.signal_stop_listener();
}

fn start(key: &ProxyKey, ca: &DeviceCa) -> Result<Entry, String> {
    let config = NetConfig {
        enable_doh: true,
        doh_server: Some(key.endpoint.clone()),
        ech_dns_policy: EchDnsPolicy {
            enabled: true,
            custom_domains: key.domains.clone(),
            public_query_name: key.ech_query_name.clone(),
        },
        timeout_secs: EGRESS_TIMEOUT_SECS,
        webview_mitm: true,
        ca_cert_pem: Some(ca.cert_pem.clone()),
        ca_key_pem: Some(ca.key_pem.clone()),
        ..NetConfig::default()
    };
    let core = start_core(config)?;
    let port = core.port().ok_or("ECH 代理未监听本地端口")?;
    crate::log_line(&format!(
        "surface-ech: 开始监听 127.0.0.1:{port}（ECH 域 {} 个，公共入口={}，出站=直连）",
        key.domains.len(),
        key.ech_query_name.as_deref().unwrap_or("目标自身"),
    ));
    Ok(Entry {
        port,
        key: key.clone(),
        core,
    })
}

/// 在独立线程上启动核心。
///
/// `browser_setup` 会被 `bridge_call` 的 async 上下文直接调用，在工作线程里
/// `block_on` 会 panic（Cannot start a runtime from within a runtime）；
/// 换到普通线程再进运行时即可。
fn start_core(config: NetConfig) -> Result<Arc<Core>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("surface-ech-start".into())
        .spawn(move || {
            let started = crate::plugins::ech_net::runtime()
                .block_on(Core::start(config))
                .map_err(|error| format!("ECH 代理启动失败：{}", error.diagnostic_message()));
            let _ = tx.send(started);
        })
        .map_err(|error| format!("ECH 代理启动线程失败：{error}"))?;
    rx.recv()
        .map_err(|_| "ECH 代理启动线程已退出".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 配置变了必须重建：核心整体重建是 fluxdo_net 的既定语义。
    #[test]
    fn 配置快照按端点上游与域名比较() {
        let base = ProxyKey {
            endpoint: "https://dns.example/query".into(),
            ech_query_name: None,
            domains: vec!["example.com".into()],
        };
        assert_eq!(base.clone(), base);
        let mut other = base.clone();
        other.domains.push("cdn.example.com".into());
        assert_ne!(base, other);
        let mut other = base.clone();
        other.ech_query_name = Some("cloudflare-ech.com".into());
        assert_ne!(base, other);
    }
}
