//! M3 分项诊断：只输出错误类别、耗时、状态码与方案版本，不记录 URL、正文或凭据。
use std::net::ToSocketAddrs;
use std::sync::Arc;
use std::time::{Duration, Instant};

use lifeboard_core::platform::SettingsStore;
use serde_json::{json, Value};

use crate::plugins::ech_net;
use crate::plugins::http_profile::{select_profile, SelectedProfile};
use crate::plugins::proxy::{self, ProxyPolicy};

const TIMEOUT: Duration = Duration::from_secs(8);
/// 诊断只读响应头与状态码，响应体最多读这么多字节。
const MAX_DIAG_BODY_BYTES: usize = 64 * 1024;

pub(crate) fn diagnose(
    settings: Arc<dyn SettingsStore>,
    params: Option<&Value>,
) -> Result<Value, String> {
    let kind = params
        .and_then(|value| value.get("kind"))
        .and_then(Value::as_str)
        .ok_or("缺少诊断类型")?;
    let plugin_id = params
        .and_then(|value| value.get("pluginId"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let enabled = settings.get("pluginNetworkHttpEnabled").trim() != "false";
    let profile = if enabled {
        select_profile(settings.as_ref(), plugin_id)?
    } else {
        None
    };
    match kind {
        "dns" => diagnose_dns(profile, params),
        "http" => diagnose_http(settings, profile, params),
        _ => Err("不支持的诊断类型".into()),
    }
}

fn diagnose_dns(
    profile: Option<SelectedProfile>,
    params: Option<&Value>,
) -> Result<Value, String> {
    let host = params
        .and_then(|value| value.get("host"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty()
        || host.len() > 253
        || !host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'.')
    {
        return Ok(error_result("dns", 0, "invalid", profile.as_ref()));
    }
    let started = Instant::now();
    let count = if profile.as_ref().is_some_and(|item| item.mode == "ech") {
        match profile.as_ref().and_then(|item| item.doh_url.as_deref()) {
            Some(endpoint) => match ech_net::resolve_host(
                endpoint,
                &host,
                profile.as_ref().and_then(|item| item.ech_query_name.as_deref()),
            ) {
                Ok(count) => Ok(count),
                Err(error) => Err(classify_text(&error)),
            },
            None => Err("invalid"),
        }
    } else {
        match (host.as_str(), 0u16).to_socket_addrs() {
            Ok(addresses) => Ok(addresses.count()),
            Err(error) => Err(classify_text(&error.to_string())),
        }
    };
    let elapsed = started.elapsed().as_millis() as u64;
    Ok(match count {
        Ok(count) => {
            let mut value = json!({
                "ok": true,
                "kind": "dns",
                "durationMs": elapsed,
                "addressCount": count,
            });
            annotate(&mut value, profile.as_ref());
            value
        }
        Err(kind) => error_result("dns", elapsed, kind, profile.as_ref()),
    })
}

fn diagnose_http(
    settings: Arc<dyn SettingsStore>,
    profile: Option<SelectedProfile>,
    params: Option<&Value>,
) -> Result<Value, String> {
    let raw_url = params
        .and_then(|value| value.get("url"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if raw_url.is_empty() || raw_url.len() > 2048 {
        return Ok(error_result("http", 0, "invalid", profile.as_ref()));
    }
    let url = match reqwest::Url::parse(raw_url) {
        Ok(url)
            if (url.scheme() == "http" || url.scheme() == "https")
                && url.username().is_empty()
                && url.password().is_none()
                && url.host_str().is_some() =>
        {
            url
        }
        _ => return Ok(error_result("http", 0, "invalid", profile.as_ref())),
    };
    if profile.as_ref().is_some_and(|item| item.mode == "ech") {
        if url.scheme() != "https" || url.domain().is_none() {
            return Ok(error_result("http", 0, "invalid", profile.as_ref()));
        }
        let started = Instant::now();
        let result = match profile.as_ref().and_then(|item| item.doh_url.as_deref()) {
            Some(endpoint) => {
                let headers = std::collections::BTreeMap::from([(
                    "accept".to_string(),
                    "*/*".to_string(),
                )]);
                match ech_net::send(ech_net::EchRequest {
                    method: "GET",
                    url: &url,
                    headers: &headers,
                    body: None,
                    doh_endpoint: endpoint,
                    host: url.host_str().unwrap_or(""),
                    ech_query_name: profile
                        .as_ref()
                        .and_then(|item| item.ech_query_name.as_deref()),
                    timeout: TIMEOUT,
                    follow: false,
                    max_bytes: MAX_DIAG_BODY_BYTES,
                }) {
                    Ok(response) => Ok(response.status),
                    Err(error) => Err(error.kind),
                }
            }
            None => Err("invalid"),
        };
        let elapsed = started.elapsed().as_millis() as u64;
        return Ok(match result {
            Ok(status) => {
                let mut value = json!({
                    "ok": true,
                    "kind": "http",
                    "durationMs": elapsed,
                    "status": status,
                });
                annotate(&mut value, profile.as_ref());
                value
            }
            Err(kind) => error_result("http", elapsed, kind, profile.as_ref()),
        });
    }
    let mut builder = reqwest::blocking::Client::builder()
        .timeout(TIMEOUT)
        .redirect(reqwest::redirect::Policy::none());
    match profile.as_ref().map(|item| item.mode.as_str()) {
        Some("direct") => builder = builder.no_proxy(),
        Some("manual") => {
            let host = profile.as_ref().and_then(|item| item.host.as_deref()).unwrap_or("");
            let port = profile.as_ref().and_then(|item| item.port).unwrap_or(0);
            let proxy = reqwest::Proxy::all(format!("http://{host}:{port}")).map_err(|error| error.to_string())?;
            builder = builder.proxy(proxy);
        }
        Some("system") => {
            builder = match proxy::system_proxy() {
                Some(address) => builder.proxy(reqwest::Proxy::all(address.as_str()).map_err(|error| error.to_string())?),
                None => builder.no_proxy(),
            };
        }
        _ => {
            builder = match ProxyPolicy::new(settings).current() {
                Some(address) => builder.proxy(reqwest::Proxy::all(address.as_str()).map_err(|error| error.to_string())?),
                None => builder.no_proxy(),
            };
        }
    }
    let client = builder.build().map_err(|_| "诊断客户端创建失败")?;
    let started = Instant::now();
    let result = client.get(url).header("Accept", "*/*").send();
    let elapsed = started.elapsed().as_millis() as u64;
    Ok(match result {
        Ok(response) => {
            let mut value = json!({
                "ok": true,
                "kind": "http",
                "durationMs": elapsed,
                "status": response.status().as_u16(),
            });
            annotate(&mut value, profile.as_ref());
            value
        }
        Err(error) => error_result("http", elapsed, classify_error(&error), profile.as_ref()),
    })
}

fn annotate(value: &mut Value, profile: Option<&SelectedProfile>) {
    if let Some(profile) = profile {
        value["profileId"] = Value::from(profile.id.as_str());
        value["profileRevision"] = Value::from(profile.revision);
        value["mode"] = Value::from(profile.mode.as_str());
    }
}

fn error_result(
    kind: &str,
    elapsed: u64,
    error_kind: &str,
    profile: Option<&SelectedProfile>,
) -> Value {
    let mut value = json!({
        "ok": false,
        "kind": kind,
        "durationMs": elapsed,
        "errorKind": error_kind,
    });
    annotate(&mut value, profile);
    value
}

fn classify_text(text: &str) -> &'static str {
    let lower = text.to_ascii_lowercase();
    if lower.contains("timeout") || lower.contains("timed out") || lower.contains("超时") {
        "timeout"
    } else if lower.contains("dns") || lower.contains("name or service") || lower.contains("resolve") {
        "dns"
    } else if lower.contains("certificate") || lower.contains("tls") {
        "tls"
    } else if lower.contains("connect") {
        "connect"
    } else {
        "other"
    }
}

fn classify_error(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        return "timeout";
    }
    classify_text(&format!("{error:?}"))
}
