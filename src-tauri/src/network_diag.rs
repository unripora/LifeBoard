//! M3 分项诊断：只输出错误类别、耗时、状态码与方案版本，不记录 URL、正文或凭据。
use std::net::ToSocketAddrs;
use std::sync::Arc;
use std::time::{Duration, Instant};

use lifeboard_core::platform::SettingsStore;
use serde_json::{json, Value};

use crate::plugins::http_doh;
use crate::plugins::http_profile::{select_profile, SelectedProfile};
use crate::plugins::proxy::{self, ProxyPolicy};

const TIMEOUT: Duration = Duration::from_secs(8);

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
    let count = if profile.as_ref().is_some_and(|item| item.mode == "cloudflare") {
        let endpoint = profile.as_ref().and_then(|item| item.doh_url.as_deref());
        match http_doh::resolve_with_endpoint(&host, TIMEOUT, endpoint) {
            Ok((addresses, _)) => Ok(addresses.len()),
            Err(error) => Err(classify_text(&error)),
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
    let mut builder = reqwest::blocking::Client::builder()
        .timeout(TIMEOUT)
        .redirect(reqwest::redirect::Policy::none());
    match profile.as_ref().map(|item| item.mode.as_str()) {
        Some("cloudflare") => {
            let upstream = profile.as_ref().and_then(|item| {
                Some((item.upstream_host.as_deref()?, item.upstream_port?))
            });
            if let Some((host, port)) = upstream {
                // 与插件 HTTP 路由一致：配置了上游代理时由代理建立目标连接。
                builder = builder.proxy(
                    reqwest::Proxy::all(format!("http://{host}:{port}"))
                        .map_err(|error| error.to_string())?,
                );
            } else {
                if url.scheme() != "https" || url.domain().is_none() {
                    return Ok(error_result("http", 0, "invalid", profile.as_ref()));
                }
                let host = url.host_str().unwrap_or("");
                let endpoint = profile.as_ref().and_then(|item| item.doh_url.as_deref());
                match http_doh::resolve_with_endpoint(host, TIMEOUT, endpoint) {
                    Ok((addresses, _)) => {
                        builder = builder.no_proxy().resolve_to_addrs(host, &addresses);
                    }
                    Err(error) => {
                        return Ok(error_result("http", 0, classify_text(&error), profile.as_ref()));
                    }
                }
            }
        }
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
