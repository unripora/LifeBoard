//! 代理端口的行为测试：真实起监听、走原始 TCP，验证令牌/白名单/审计/转发。

use super::ProxyService;
use crate::proxy::policy;
use crate::proxy::store::ProxyStore;
use crate::proxy::types::{
    FetchRequest, FetchResult, ProxyBackend, ProxyConfigureRequest, DEFAULT_HOST,
};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

struct FakeBackend {
    allow: Vec<String>,
}

impl ProxyBackend for FakeBackend {
    fn manifest_allowlist(&self, _plugin_id: &str) -> Option<Vec<String>> {
        Some(self.allow.clone())
    }
    fn effective_allowlist(&self, _plugin_id: &str) -> Option<Vec<String>> {
        Some(self.allow.clone())
    }
    fn fetch(&self, plugin_id: &str, request: FetchRequest) -> FetchResult {
        FetchResult {
            ok: true,
            status: 200,
            headers: BTreeMap::new(),
            body: format!("{}|{}|{}", plugin_id, request.method, request.url),
            body_base64: None,
            error: None,
        }
    }
}

fn temp_file(tag: &str) -> std::path::PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    std::env::temp_dir().join(format!(
        "lifeboard_proxy_srv_{tag}_{}_{}_{nanos}.json",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    ))
}

fn start_service(tag: &str) -> (ProxyService, u16, std::path::PathBuf) {
    let path = temp_file(tag);
    let store = ProxyStore::open(&path);
    let backend = Arc::new(FakeBackend {
        allow: vec!["api.example.com".into(), "*.cdn.example.com".into()],
    });
    let service = ProxyService::new(store, backend);
    let status = service.configure(ProxyConfigureRequest {
        enabled: true,
        port: Some(0),
        ..Default::default()
    });
    assert!(status.running, "代理未启动：{:?}", status.message);
    let port = status.actual_port;
    (service, port, path)
}

fn raw_request(port: u16, request: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    let mut text = String::new();
    stream.read_to_string(&mut text).unwrap();
    let status = text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(0);
    let body = text.split("\r\n\r\n").nth(1).unwrap_or_default().to_string();
    (status, body)
}

#[test]
fn 健康检查与未知路径() {
    let (service, port, path) = start_service("health");
    let (status, body) = raw_request(port, "GET /health HTTP/1.1\r\nHost: x\r\n\r\n");
    assert_eq!(status, 200);
    assert!(body.contains("lifeboard-proxy"));

    let (status, _) = raw_request(port, "GET /other HTTP/1.1\r\nHost: x\r\n\r\n");
    assert_eq!(status, 404);
    drop(service);
    let _ = std::fs::remove_file(path);
}

#[test]
fn 无令牌与白名单外域名被拒绝并记审计() {
    let (service, port, path) = start_service("reject");

    let (status, body) = raw_request(
        port,
        "POST /fetch HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}",
    );
    assert_eq!(status, 401);
    assert!(body.contains("token"));

    let token = service.token("dsh", false);
    let payload = r#"{"url":"https://evil.example.org/x"}"#;
    let request = format!(
        "POST /fetch HTTP/1.1\r\nHost: x\r\nX-Plugin-Token: {token}\r\nContent-Length: {}\r\n\r\n{payload}",
        payload.len()
    );
    let (status, body) = raw_request(port, &request);
    assert_eq!(status, 403);
    assert!(body.contains("白名单"));

    let audits = service.audits(10);
    assert_eq!(audits.len(), 2);
    assert_eq!(audits[0].status, 403);
    assert_eq!(audits[1].status, 401);
    drop(service);
    let _ = std::fs::remove_file(path);
}

#[test]
fn 白名单内域名转发并返回后端结果() {
    let (service, port, path) = start_service("forward");
    let token = service.token("dsh", false);
    let payload = r#"{"url":"https://api.example.com/data","method":"post"}"#;
    let request = format!(
        "POST /fetch HTTP/1.1\r\nHost: x\r\nX-Plugin-Token: {token}\r\nContent-Length: {}\r\n\r\n{payload}",
        payload.len()
    );
    let (status, body) = raw_request(port, &request);
    assert_eq!(status, 200);
    assert!(body.contains("dsh|POST|https://api.example.com/data"));

    let audits = service.audits(10);
    assert_eq!(audits[0].status, 200);
    assert!(audits[0].ok);
    drop(service);
    let _ = std::fs::remove_file(path);
}

#[test]
fn 绑远端未确认时拒绝启用且保持旧配置() {
    let path = temp_file("confirm");
    let service =
        ProxyService::new(ProxyStore::open(&path), Arc::new(FakeBackend { allow: vec![] }));
    let status = service.configure(ProxyConfigureRequest {
        enabled: true,
        host: Some("0.0.0.0".into()),
        port: Some(0),
        ..Default::default()
    });
    assert!(status.requires_confirmation);
    assert!(!status.running);
    assert_eq!(status.host, DEFAULT_HOST);
    drop(service);
    let _ = std::fs::remove_file(path);
}

#[test]
fn 白名单规范化与域名匹配规则() {
    assert_eq!(
        policy::normalize_allowlist_entry(" API.Example.com "),
        Some("api.example.com".into())
    );
    assert_eq!(
        policy::normalize_allowlist_entry("*.cdn.example.com"),
        Some("*.cdn.example.com".into())
    );
    assert!(policy::normalize_allowlist_entry("https://a.com").is_none());
    assert!(policy::normalize_allowlist_entry("a b").is_none());

    let allow = vec!["example.com".to_string(), "*.cdn.example.com".to_string()];
    assert!(policy::is_host_allowed("example.com", &allow));
    assert!(!policy::is_host_allowed("cdn.example.com", &allow));
    assert!(policy::is_host_allowed("a.cdn.example.com", &allow));
    assert!(!policy::is_host_allowed("notexample.com", &allow));
}

#[test]
fn 配置端口越界会被夹到合法范围() {
    let path = temp_file("clamp");
    let service =
        ProxyService::new(ProxyStore::open(&path), Arc::new(FakeBackend { allow: vec![] }));
    let status = service.configure(ProxyConfigureRequest {
        enabled: false,
        port: Some(70000),
        ..Default::default()
    });
    assert_eq!(status.port, 65535);
    drop(service);
    let _ = std::fs::remove_file(path);
}
