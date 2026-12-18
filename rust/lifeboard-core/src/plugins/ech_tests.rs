use super::*;
use base64::Engine as _;

#[test]
fn 信封与_base64_校验() {
    let bad = ech_http_send("{".into());
    let value: Value = serde_json::from_str(&bad).unwrap();
    assert_eq!(value["ok"], false);
    assert_eq!(value["kind"], "invalid");

    let plain = ech_http_send(
        json!({
            "method": "GET",
            "url": "http://example.com/",
            "dohEndpoint": "https://dns.example/dns-query",
            "timeoutMs": 1000
        })
        .to_string(),
    );
    let value: Value = serde_json::from_str(&plain).unwrap();
    assert_eq!(value["ok"], false);
    assert_eq!(value["kind"], "invalid");

    let missing_doh = ech_http_send(
        json!({
            "method": "GET",
            "url": "https://example.com/",
            "dohEndpoint": " ",
            "timeoutMs": 1000
        })
        .to_string(),
    );
    assert_eq!(serde_json::from_str::<Value>(&missing_doh).unwrap()["kind"], "invalid");
}

#[test]
fn 每设备_ca_可重复读取且指纹一致() {
    let dir = std::env::temp_dir().join(format!("lifeboard_ech_ca_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let first: Value = serde_json::from_str(&device_ca_ensure(dir.display().to_string())).unwrap();
    assert_eq!(first["ok"], true);
    assert_eq!(first["result"]["created"], true);
    let second: Value = serde_json::from_str(&device_ca_ensure(dir.display().to_string())).unwrap();
    assert_eq!(second["result"]["created"], false);
    assert_eq!(first["result"]["sha1"], second["result"]["sha1"]);
    assert_eq!(first["result"]["sha256"], second["result"]["sha256"]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn doh_不可达时明确失败不回退系统解析() {
    let raw = ech_http_send(
        json!({
            "method": "GET",
            "url": "https://example.com/",
            "dohEndpoint": "https://127.0.0.1:1/dns-query",
            "timeoutMs": 1000
        })
        .to_string(),
    );
    let value: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(value["ok"], false);
    assert!(
        matches!(value["kind"].as_str(), Some("timeout" | "dns" | "connect" | "other")),
        "{value}"
    );
    assert!(!value["message"].as_str().unwrap_or_default().is_empty());
}

#[test]
fn 代理参数校验失败不改动现有监听() {
    let value: Value = serde_json::from_str(&ech_proxy_start(
        "x".into(),
        " ".into(),
        None,
        vec![],
        "bad".into(),
        "bad".into(),
    ))
    .unwrap();
    assert_eq!(value["ok"], false);
    assert_eq!(value["kind"], "invalid");
    let stopped: Value = serde_json::from_str(&ech_proxy_stop("x".into())).unwrap();
    assert_eq!(stopped["ok"], true);
}

#[test]
fn webview_证书校验默认拒绝非法输入与未运行代理() {
    assert!(!ech_proxy_verify_webview_leaf(
        "missing".into(),
        "not-base64!!".into(),
        "linux.do".into(),
    ));
    assert!(!ech_proxy_verify_webview_leaf(
        "missing".into(),
        base64::engine::general_purpose::STANDARD.encode([1_u8, 2, 3]),
        "linux.do".into(),
    ));
    assert!(!ech_proxy_verify_webview_leaf(
        "missing".into(),
        base64::engine::general_purpose::STANDARD.encode([1_u8, 2, 3]),
        " ".into(),
    ));
}
