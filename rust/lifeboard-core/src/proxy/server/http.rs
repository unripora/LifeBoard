//! HTTP 处理：只认 `/health` 与 `/fetch`，其余一律 404。
//!
//! 请求解析刻意保持最小实现：插件代理只需要 POST + JSON + 少量头，
//! 引入完整 HTTP 栈会让「只允许这些方法/路径」的安全边界变得不直观。

use super::super::policy;
use super::super::types::{FetchRequest, ProxyAuditEntry};
use super::service::Shared;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

const MAX_HEADER_BYTES: usize = 64 * 1024;
/// 请求体上限：`/fetch` 只收一段 JSON，1 MiB 足够；超出回 413，不读入内存
pub(super) const MAX_BODY_BYTES: usize = 1024 * 1024;
/// 同时处理的连接上限；超出直接关闭新连接，避免每连接一线程被打爆
const MAX_CONNECTIONS: usize = 64;
const IO_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) fn accept_loop(
    listener: TcpListener,
    shared: Arc<Shared>,
    bound_host: String,
    stop: Arc<AtomicBool>,
) {
    let active = Arc::new(AtomicUsize::new(0));
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((mut stream, addr)) => {
                // 监听 socket 是非阻塞的；Windows 下 accept 出的连接会继承该属性，
                // 不改回阻塞，后续 read/write_all 会因 WouldBlock 直接失败
                if stream.set_nonblocking(false).is_err() {
                    continue;
                }
                if active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
                    active.fetch_sub(1, Ordering::SeqCst);
                    eprintln!("[lifeboard-core] 代理并发连接已达上限 {MAX_CONNECTIONS}，关闭来自 {addr} 的连接");
                    continue;
                }
                let guard = ConnectionGuard(Arc::clone(&active));
                let shared = Arc::clone(&shared);
                let host = bound_host.clone();
                thread::spawn(move || {
                    let _guard = guard;
                    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
                    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
                    let response = match read_request(&mut stream) {
                        Some(ReadOutcome::Request(mut request)) => {
                            request.remote = addr.ip().to_string();
                            handle_request(&shared, &host, &request)
                        }
                        Some(ReadOutcome::TooLarge(request)) => json_response(
                            413,
                            json!({ "ok": false, "error": format!("请求体超过 {} KiB 上限", MAX_BODY_BYTES / 1024) }),
                            cors_headers(&request),
                        ),
                        None => return,
                    };
                    let _ = write_response(&mut stream, response);
                });
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(30));
            }
            Err(error) if is_transient_accept_error(&error) => {
                eprintln!("[lifeboard-core] 代理 accept 暂时性错误，继续监听：{error}");
                thread::sleep(Duration::from_millis(100));
            }
            Err(error) => {
                // 致命错误：置 stop 让服务状态如实变为「未运行」，而不是静默退出
                eprintln!("[lifeboard-core] 代理 accept 致命错误，监听已退出：{error}");
                stop.store(true, Ordering::SeqCst);
                break;
            }
        }
    }
}

/// 连接计数守卫：处理线程结束（含 panic）时归还名额。
struct ConnectionGuard(Arc<AtomicUsize>);

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// 不影响监听 socket 本身的错误：单个连接被对端中断、被信号打断、
/// 或文件句柄/缓冲区暂时耗尽（等其它连接释放后可恢复）。
fn is_transient_accept_error(error: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    if matches!(
        error.kind(),
        ErrorKind::Interrupted
            | ErrorKind::ConnectionAborted
            | ErrorKind::ConnectionReset
            | ErrorKind::ConnectionRefused
            | ErrorKind::TimedOut
            | ErrorKind::OutOfMemory
    ) {
        return true;
    }
    // EMFILE/ENFILE/ENOBUFS（Unix）与 WSAEMFILE/WSAENOBUFS（Windows）
    let transient_codes: &[i32] = if cfg!(windows) { &[10024, 10055] } else { &[23, 24, 105] };
    error
        .raw_os_error()
        .map(|code| transient_codes.contains(&code))
        .unwrap_or(false)
}

struct HttpRequest {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
    remote: String,
}

struct HttpResponse {
    status: u16,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

fn handle_request(shared: &Shared, bound_host: &str, request: &HttpRequest) -> HttpResponse {
    let cors = cors_headers(request);
    if request.method == "OPTIONS" {
        return HttpResponse { status: 204, headers: cors, body: Vec::new() };
    }
    let config = {
        let store = shared.store.lock().unwrap();
        store.config()
    };
    if !policy::is_ip_allowed(&request.remote, bound_host, &config.ip_allowlist) {
        return json_response(403, json!({ "ok": false, "error": "来源 IP 不在白名单" }), cors);
    }
    match request.path.as_str() {
        "/health" => json_response(200, json!({ "ok": true, "app": "lifeboard-proxy" }), cors),
        "/fetch" => {
            if request.method != "POST" {
                return json_response(405, json!({ "ok": false, "error": "只支持 POST" }), cors);
            }
            handle_fetch(shared, request, cors)
        }
        _ => json_response(404, json!({ "ok": false, "error": "未知路径" }), cors),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FetchPayload {
    url: Option<String>,
    method: Option<String>,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    body: Option<String>,
    timeout_ms: Option<u64>,
}

fn handle_fetch(shared: &Shared, request: &HttpRequest, cors: BTreeMap<String, String>) -> HttpResponse {
    let token = request
        .headers
        .get("x-plugin-token")
        .cloned()
        .unwrap_or_default();
    let plugin_id = {
        let store = shared.store.lock().unwrap();
        store.plugin_id_for_token(&token).map(str::to_string)
    };
    let Some(plugin_id) = plugin_id else {
        audit(shared, "-", "-", "-", 401, false, Some("token 无效"));
        return json_response(
            401,
            json!({ "ok": false, "error": "token 无效，请在插件详情页查看令牌" }),
            cors,
        );
    };

    let payload: FetchPayload = match serde_json::from_slice(&request.body) {
        Ok(payload) => payload,
        Err(_) => {
            return reject(shared, &plugin_id, "-", "-", 400, "请求体不是合法 JSON", cors)
        }
    };
    let url = payload.url.clone().unwrap_or_default();
    let Some((_scheme, host)) = policy::parse_http_target(&url) else {
        return reject(
            shared,
            &plugin_id,
            payload.method.as_deref().unwrap_or("-"),
            &url,
            400,
            &format!("url 不合法：{}", truncate(&url, 120)),
            cors,
        );
    };

    // 覆盖值（plugin.proxy.allowlist.set）优先，与白名单视图同一口径
    let allowlist = match shared.effective_allowlist(&plugin_id) {
        Some(list) => list,
        None => {
            return reject(
                shared,
                &plugin_id,
                payload.method.as_deref().unwrap_or("-"),
                &url,
                400,
                "插件未安装或 manifest 不可读",
                cors,
            )
        }
    };
    if allowlist.is_empty() || !policy::is_host_allowed(&host, &allowlist) {
        return reject(
            shared,
            &plugin_id,
            payload.method.as_deref().unwrap_or("-"),
            &url,
            403,
            &format!("域名不在白名单：{host}"),
            cors,
        );
    }

    let method = payload
        .method
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_uppercase())
        .unwrap_or_else(|| "GET".to_string());
    let result = shared.backend.fetch(
        &plugin_id,
        FetchRequest {
            url: url.clone(),
            method: method.clone(),
            headers: payload.headers,
            body: payload.body,
            timeout_ms: payload.timeout_ms,
            allowlist,
        },
    );
    audit(shared, &plugin_id, &method, &url, 200, result.ok, result.error.as_deref());
    json_response(
        200,
        json!({
            "ok": result.ok,
            "status": result.status,
            "headers": result.headers,
            "body": result.body,
            "bodyBase64": result.body_base64,
            "error": result.error,
        }),
        cors,
    )
}

fn reject(
    shared: &Shared,
    plugin_id: &str,
    method: &str,
    url: &str,
    status: u16,
    message: &str,
    cors: BTreeMap<String, String>,
) -> HttpResponse {
    audit(shared, plugin_id, method, url, status, false, Some(message));
    json_response(status, json!({ "ok": false, "error": message }), cors)
}

fn audit(
    shared: &Shared,
    plugin_id: &str,
    method: &str,
    url: &str,
    status: u16,
    ok: bool,
    error: Option<&str>,
) {
    let mut store = shared.store.lock().unwrap();
    let time = store.now_millis();
    store.record(ProxyAuditEntry {
        time,
        plugin_id: plugin_id.to_string(),
        method: method.to_string(),
        url: url.to_string(),
        status,
        ok,
        error: error.map(str::to_string),
    });
}

fn truncate(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

fn cors_headers(request: &HttpRequest) -> BTreeMap<String, String> {
    let mut headers = BTreeMap::new();
    headers.insert("Access-Control-Allow-Methods".into(), "GET, POST, OPTIONS".into());
    headers.insert("Access-Control-Allow-Headers".into(), "content-type, x-plugin-token".into());
    headers.insert("Access-Control-Max-Age".into(), "600".into());
    headers.insert("Vary".into(), "Origin".into());
    if let Some(origin) = policy::allowed_origin(request.headers.get("origin").map(String::as_str)) {
        headers.insert("Access-Control-Allow-Origin".into(), origin);
    }
    if request
        .headers
        .get("access-control-request-private-network")
        .map(|value| value.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
    {
        headers.insert("Access-Control-Allow-Private-Network".into(), "true".into());
    }
    headers
}

fn json_response(status: u16, value: Value, cors: BTreeMap<String, String>) -> HttpResponse {
    let mut headers = cors;
    headers.insert("Content-Type".into(), "application/json; charset=utf-8".into());
    headers.insert("Cache-Control".into(), "no-store".into());
    HttpResponse { status, headers, body: value.to_string().into_bytes() }
}

/// 读请求的结果：正常请求，或请求体超限（只带请求头，用于回 413 的 CORS）。
enum ReadOutcome {
    Request(HttpRequest),
    TooLarge(HttpRequest),
}

fn read_request(stream: &mut TcpStream) -> Option<ReadOutcome> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(index) = find_bytes(&buffer, b"\r\n\r\n") {
            break index + 4;
        }
        if buffer.len() > MAX_HEADER_BYTES {
            return None;
        }
    };

    let head = String::from_utf8_lossy(&buffer[..header_end]).to_string();
    let mut lines = head.split("\r\n");
    let mut start = lines.next()?.split_whitespace();
    let method = start.next()?.to_string();
    let path = start.next()?.split('?').next()?.to_string();
    let mut headers = BTreeMap::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((key, value)) = line.split_once(':') {
            headers.insert(key.trim().to_lowercase(), value.trim().to_string());
        }
    }

    let length = headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    // 令牌校验之前就要读体，必须先按 Content-Length 卡上限，不能照单全收
    if length > MAX_BODY_BYTES {
        return Some(ReadOutcome::TooLarge(HttpRequest {
            method,
            path,
            headers,
            body: Vec::new(),
            remote: String::new(),
        }));
    }
    while buffer.len() < header_end + length {
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
    let body = buffer[header_end..buffer.len().min(header_end + length)].to_vec();
    Some(ReadOutcome::Request(HttpRequest { method, path, headers, body, remote: String::new() }))
}

fn write_response(stream: &mut TcpStream, response: HttpResponse) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\n",
        response.status,
        reason_phrase(response.status)
    );
    for (key, value) in &response.headers {
        head.push_str(&format!("{key}: {value}\r\n"));
    }
    head.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        response.body.len()
    ));
    stream.write_all(head.as_bytes())?;
    stream.write_all(&response.body)?;
    stream.flush()
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        _ => "OK",
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}
