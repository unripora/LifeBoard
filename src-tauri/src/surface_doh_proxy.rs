//! Windows 沉浸页的 Cloudflare DoH 本地回环代理。
//!
//! 只绑定 127.0.0.1 动态端口；只接受 CONNECT 443；目标域名必须通过 Cloudflare DoH
//! 解析为公网地址，失败直接报错，不回落系统 DNS。代理只转发 TLS 字节，不终止 TLS。
//! Windows 上还会校验连接方 PID 属于本应用进程树，防止其他本机程序借用该代理。
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;

type UpstreamProxy = (String, u16);
type ProxyKey = (PathBuf, Option<String>, Option<UpstreamProxy>);
static PROXIES: OnceLock<Mutex<HashMap<ProxyKey, Arc<DohProxy>>>> = OnceLock::new();

/// 为某个浏览器数据目录准备或复用本地代理，返回监听端口。
pub(crate) fn ensure(
    data_dir: &Path,
    endpoint: Option<&str>,
    upstream: Option<UpstreamProxy>,
) -> Result<u16, String> {
    let map = PROXIES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|error| error.into_inner());
    let key = (data_dir.to_path_buf(), endpoint.map(str::to_string), upstream.clone());
    if let Some(proxy) = guard.get(&key) {
        return Ok(proxy.port);
    }
    let proxy = Arc::new(DohProxy::start(endpoint, upstream)?);
    let port = proxy.port;
    guard.insert(key, proxy);
    Ok(port)
}

pub(crate) fn release(data_dir: &Path, endpoint: Option<&str>, upstream: Option<UpstreamProxy>) {
    let map = PROXIES.get_or_init(|| Mutex::new(HashMap::new()));
    let proxy = map
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .remove(&(data_dir.to_path_buf(), endpoint.map(str::to_string), upstream));
    if let Some(proxy) = proxy {
        crate::log_line(&format!("surface-doh: 释放监听 port={}", proxy.port));
        proxy.shutdown();
    }
}

struct DohProxy {
    port: u16,
    stop: Arc<AtomicBool>,
    state: Arc<ProxyState>,
}

impl DohProxy {
    fn start(endpoint: Option<&str>, upstream: Option<UpstreamProxy>) -> Result<Self, String> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .map_err(|error| format!("DoH 代理监听失败：{error}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|error| format!("DoH 代理监听配置失败：{error}"))?;
        let port = listener
            .local_addr()
            .map_err(|error| format!("DoH 代理地址读取失败：{error}"))?
            .port();
        crate::log_line(&format!(
            "surface-doh: 开始监听 127.0.0.1:{port}（出站={}）",
            if upstream.is_some() { "上游代理" } else { "直连" }
        ));
        let stop = Arc::new(AtomicBool::new(false));
        let state = Arc::new(ProxyState::new(endpoint, upstream));
        let accept_stop = stop.clone();
        let accept_state = state.clone();
        thread::Builder::new()
            .name("surface-doh-accept".into())
            .spawn(move || accept_loop(listener, accept_stop, accept_state))
            .map_err(|error| format!("DoH 代理线程启动失败：{error}"))?;
        Ok(Self { port, stop, state })
    }

    fn shutdown(&self) {
        self.stop.store(true, Ordering::SeqCst);
        self.state.shutdown();
    }
}

struct ProxyState {
    next_id: AtomicU64,
    active: Mutex<HashMap<u64, Vec<TcpStream>>>,
    endpoint: Option<String>,
    upstream: Option<UpstreamProxy>,
}

impl ProxyState {
    fn new(endpoint: Option<&str>, upstream: Option<UpstreamProxy>) -> Self {
        Self {
            next_id: AtomicU64::new(1),
            active: Mutex::new(HashMap::new()),
            endpoint: endpoint.map(str::to_string),
            upstream,
        }
    }

    fn shutdown(&self) {
        let sockets: Vec<Vec<TcpStream>> = self
            .active
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .drain()
            .map(|(_, streams)| streams)
            .collect();
        for streams in sockets {
            for stream in streams {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
    }
}

fn accept_loop(listener: TcpListener, stop: Arc<AtomicBool>, state: Arc<ProxyState>) {
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((client, peer)) => {
                let active_count = state
                    .active
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .len();
                if active_count >= 128 {
                    crate::log_line("surface-doh: 并发连接超过上限，拒绝连接");
                    let _ = respond(&client, "503 Service Unavailable");
                    continue;
                }
                let local_port = match client.local_addr() {
                    Ok(address) => address.port(),
                    Err(_) => continue,
                };
                if !caller_allowed(peer.port(), local_port) {
                    crate::log_line("surface-doh: 拒绝非本应用进程的连接");
                    let _ = respond(&client, "403 Forbidden");
                    continue;
                }
                // Windows 上非阻塞监听套接字会让 accept 出的连接继承非阻塞，必须显式切回阻塞；
                // 否则随后的 CONNECT 头读取会立刻 WouldBlock 并静默关连接（浏览器报 ERR_CONNECTION_CLOSED）。
                configure_accepted(&client);
                let id = state.next_id.fetch_add(1, Ordering::SeqCst);
                if let Ok(clone) = client.try_clone() {
                    state
                        .active
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .insert(id, vec![clone]);
                }
                let worker_state = state.clone();
                let spawned = thread::Builder::new()
                    .name("surface-doh-client".into())
                    .spawn(move || {
                        handle_connection(client, &worker_state, id);
                        worker_state
                            .active
                            .lock()
                            .unwrap_or_else(|error| error.into_inner())
                            .remove(&id);
                    });
                if spawned.is_err() {
                    state
                        .active
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .remove(&id);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(50));
            }
            Err(_) => break,
        }
    }
}

fn configure_accepted(client: &TcpStream) {
    let _ = client.set_nonblocking(false);
    let _ = client.set_read_timeout(Some(Duration::from_secs(15)));
    let _ = client.set_write_timeout(Some(Duration::from_secs(15)));
}

fn handle_connection(mut client: TcpStream, state: &ProxyState, id: u64) {
    let header = match read_header(&mut client) {
        Some(header) => header,
        None => {
            crate::log_line("surface-doh: CONNECT 请求头读取失败");
            return;
        }
    };
    let first = header.split("\r\n").next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    let version = parts.next().unwrap_or("");
    if !method.eq_ignore_ascii_case("CONNECT") || version.is_empty() {
        crate::log_line("surface-doh: 拒绝非 CONNECT 请求");
        let _ = respond(&client, "405 Method Not Allowed");
        return;
    }
    let Some((host, port)) = parse_target(target) else {
        crate::log_line("surface-doh: CONNECT 目标格式无效");
        let _ = respond(&client, "400 Bad Request");
        return;
    };
    if port != 443 {
        crate::log_line("surface-doh: 拒绝非 443 端口");
        let _ = respond(&client, "403 Forbidden");
        return;
    }
    let normalized = host.trim_end_matches('.').to_ascii_lowercase();
    let addresses = match resolve_target(&normalized, state.endpoint.as_deref()) {
        Ok(addresses) if !addresses.is_empty() => addresses,
        _ => {
            crate::log_line("surface-doh: DoH 解析失败或无可用地址");
            let _ = respond(&client, "502 Bad Gateway");
            return;
        }
    };
    let label = if state.upstream.is_some() { "上游代理" } else { "直连" };
    let upstream = match state.upstream.as_ref() {
        Some((proxy_host, proxy_port)) => {
            connect_via_http_proxy(proxy_host, *proxy_port, &addresses, port)
        }
        None => connect_any(&addresses, port),
    };
    let Some(upstream) = upstream else {
        crate::log_line(&format!("surface-doh: 经{label}连接目标失败"));
        let _ = respond(&client, "502 Bad Gateway");
        return;
    };
    if let Ok(clone) = upstream.try_clone() {
        if let Some(streams) = state
            .active
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get_mut(&id)
        {
            streams.push(clone);
        } else {
            return;
        }
    }
    if client
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .and_then(|_| client.flush())
        .is_err()
    {
        crate::log_line("surface-doh: 向浏览器返回 200 失败");
        return;
    }
    crate::log_line(&format!("surface-doh: 隧道已建立（{label}）"));
    let _ = client.set_read_timeout(None);
    let _ = client.set_write_timeout(None);
    let (Ok(mut client_in), Ok(mut client_out), Ok(mut upstream_in), Ok(mut upstream_out)) = (
        client.try_clone(),
        client.try_clone(),
        upstream.try_clone(),
        upstream.try_clone(),
    ) else {
        return;
    };
    let _ = thread::Builder::new()
        .name("surface-doh-c2u".into())
        .spawn(move || {
            let _ = std::io::copy(&mut client_in, &mut upstream_out);
            let _ = upstream_out.shutdown(Shutdown::Write);
        });
    let _ = std::io::copy(&mut upstream_in, &mut client_out);
    let _ = client_out.shutdown(Shutdown::Write);
}

fn resolve_target(host: &str, endpoint: Option<&str>) -> Result<Vec<IpAddr>, String> {
    if host.is_empty() || host.len() > 253 {
        return Err("目标主机不合法".into());
    }
    let literal = host.contains(':')
        || host
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'.');
    if literal {
        let address: IpAddr = host.parse().map_err(|_| "目标地址不合法")?;
        return if is_public_ip(address) {
            Ok(vec![address])
        } else {
            Err("目标地址不是公网地址".into())
        };
    }
    if !host
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'.')
    {
        return Err("目标主机不合法".into());
    }
    let (addresses, _) = crate::plugins::http_doh::resolve_with_endpoint(
        host,
        Duration::from_secs(10),
        endpoint,
    )?;
    Ok(addresses
        .into_iter()
        .map(|address| address.ip())
        .filter(|address| is_public_ip(*address))
        .collect())
}

fn is_public_ip(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_broadcast()
                && !ip.is_documentation()
                && !ip.is_unspecified()
                && !ip.is_multicast()
        }
        IpAddr::V6(ip) => {
            let first = ip.octets()[0];
            !ip.is_loopback()
                && !ip.is_unspecified()
                && !ip.is_multicast()
                && (first & 0xfe) != 0xfc
                && (first != 0xfe || (ip.octets()[1] & 0xc0) != 0x80)
                && ip.to_ipv4_mapped().is_none()
        }
    }
}

fn connect_any(addresses: &[IpAddr], port: u16) -> Option<TcpStream> {
    for address in addresses {
        let socket = SocketAddr::new(*address, port);
        if let Ok(stream) = TcpStream::connect_timeout(&socket, Duration::from_secs(6)) {
            return Some(stream);
        }
    }
    None
}

/// 先按 DoH 结果选目标 IP，再让上游 HTTP 代理 CONNECT 到该 IP；
/// 浏览器原始 TLS/SNI 保持原域名，因此证书校验仍针对域名。
fn connect_via_http_proxy(
    proxy_host: &str,
    proxy_port: u16,
    addresses: &[IpAddr],
    target_port: u16,
) -> Option<TcpStream> {
    let proxy_addresses: Vec<SocketAddr> =
        (proxy_host, proxy_port).to_socket_addrs().ok()?.collect();
    for target in addresses {
        let authority = if target.is_ipv6() {
            format!("[{target}]:{target_port}")
        } else {
            format!("{target}:{target_port}")
        };
        for proxy_address in &proxy_addresses {
            let Ok(mut stream) = TcpStream::connect_timeout(proxy_address, Duration::from_secs(6))
            else {
                continue;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
            let request = format!(
                "CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\nProxy-Connection: Keep-Alive\r\n\r\n"
            );
            if stream.write_all(request.as_bytes()).is_err() || stream.flush().is_err() {
                continue;
            }
            let Some(response) = read_header(&mut stream) else {
                continue;
            };
            let status = response.split("\r\n").next().unwrap_or("");
            let mut parts = status.split_whitespace();
            let version = parts.next().unwrap_or("");
            let code = parts.next().unwrap_or("");
            if version.starts_with("HTTP/") && code == "200" {
                let _ = stream.set_read_timeout(None);
                let _ = stream.set_write_timeout(None);
                return Some(stream);
            }
        }
    }
    None
}

fn read_header(client: &mut TcpStream) -> Option<String> {
    let mut raw = Vec::with_capacity(512);
    let mut byte = [0u8; 1];
    while raw.len() < 16 * 1024 {
        match client.read(&mut byte) {
            Ok(1) => {
                raw.push(byte[0]);
                if raw.ends_with(b"\r\n\r\n") {
                    return Some(String::from_utf8_lossy(&raw).into_owned());
                }
            }
            _ => return None,
        }
    }
    None
}

fn parse_target(raw: &str) -> Option<(String, u16)> {
    if raw.is_empty() || raw.len() > 300 {
        return None;
    }
    if let Some(rest) = raw.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = &rest[..end];
        let port = rest[end + 1..].strip_prefix(':')?.parse().ok()?;
        return Some((host.to_string(), port));
    }
    let (host, port) = raw.rsplit_once(':')?;
    if host.is_empty() || host.contains(':') {
        return None;
    }
    Some((host.to_string(), port.parse().ok()?))
}

fn respond(mut client: &TcpStream, status: &str) -> std::io::Result<()> {
    client.write_all(
        format!(
            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
        )
        .as_bytes(),
    )?;
    client.flush()
}

#[cfg(windows)]
fn caller_allowed(peer_port: u16, local_port: u16) -> bool {
    win_caller::caller_pid(peer_port, local_port)
        .map(win_caller::is_self_or_descendant)
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn caller_allowed(_peer_port: u16, _local_port: u16) -> bool {
    true
}

#[cfg(windows)]
mod win_caller {
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_ALL,
    };
    use windows::Win32::Networking::WinSock::AF_INET;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    pub fn caller_pid(peer_port: u16, local_port: u16) -> Option<u32> {
        let af = AF_INET.0 as u32;
        let mut size = 0u32;
        unsafe {
            let _ = GetExtendedTcpTable(
                None,
                &mut size,
                false,
                af,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            );
        }
        if size == 0 {
            return None;
        }
        let mut buffer = vec![0u32; (size as usize + 3) / 4];
        let result = unsafe {
            GetExtendedTcpTable(
                Some(buffer.as_mut_ptr() as *mut c_void),
                &mut size,
                false,
                af,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            )
        };
        if result != 0 {
            return None;
        }
        let count = unsafe { *(buffer.as_ptr() as *const u32) } as usize;
        let rows = unsafe {
            std::slice::from_raw_parts(
                (buffer.as_ptr() as *const u8).add(4) as *const MIB_TCPROW_OWNER_PID,
                count,
            )
        };
        for row in rows {
            let local = (row.dwLocalPort & 0xffff) as u16;
            let remote = (row.dwRemotePort & 0xffff) as u16;
            if local == peer_port.to_be() && remote == local_port.to_be() {
                return Some(row.dwOwningPid);
            }
        }
        None
    }

    pub fn is_self_or_descendant(pid: u32) -> bool {
        let me = std::process::id();
        if pid == me {
            return true;
        }
        let snapshot = match unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) } {
            Ok(snapshot) => snapshot,
            Err(_) => return false,
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut parents = HashMap::new();
        unsafe {
            if Process32FirstW(snapshot, &mut entry).is_ok() {
                loop {
                    parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
                    if Process32NextW(snapshot, &mut entry).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snapshot);
        }
        let mut current = pid;
        for _ in 0..64 {
            let Some(parent) = parents.get(&current).copied() else {
                return false;
            };
            if parent == me {
                return true;
            }
            if parent == 0 || parent == current {
                return false;
            }
            current = parent;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 解析_connect_目标并拒绝非_443() {
        assert_eq!(
            parse_target("example.com:443"),
            Some(("example.com".to_string(), 443))
        );
        assert_eq!(
            parse_target("[2001:db8::1]:443"),
            Some(("2001:db8::1".to_string(), 443))
        );
        assert_eq!(parse_target("example.com:8443"), Some(("example.com".to_string(), 8443)));
        assert!(parse_target("example.com").is_none());
        assert!(parse_target(":443").is_none());
    }

    #[test]
    fn 只允许公网解析结果() {
        for raw in ["127.0.0.1", "10.1.2.3", "169.254.1.1", "::1", "fc00::1", "fe80::1"] {
            assert!(!is_public_ip(raw.parse().unwrap()), "{raw}");
        }
        for raw in ["93.184.216.34", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946"] {
            assert!(is_public_ip(raw.parse().unwrap()), "{raw}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn 本机回环连接可识别为本进程调用方() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let client = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        let peer_port = client.local_addr().unwrap().port();
        let _server = listener.accept().unwrap();
        assert!(caller_allowed(peer_port, port));
    }

    /// Windows 上非阻塞监听套接字会让 accept 出的连接继承非阻塞，
    /// 不显式切回阻塞就会在读取 CONNECT 头时 WouldBlock 并静默关连接。
    #[test]
    fn 非阻塞监听派生的连接切回阻塞后可读取请求头() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        client
            .write_all(b"CONNECT 1.1.1.1:443 HTTP/1.1\r\n\r\n")
            .unwrap();
        let (mut server, _) = loop {
            match listener.accept() {
                Ok(pair) => break pair,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("accept 失败：{error}"),
            }
        };
        configure_accepted(&server);
        let header = read_header(&mut server).expect("应读取到 CONNECT 请求头");
        assert!(header.starts_with("CONNECT 1.1.1.1:443 HTTP/1.1"));
    }

    /// 经模拟上游 HTTP 代理验证完整隧道：CONNECT 解析、200 响应与双向透传。
    #[test]
    fn 经上游代理建立隧道并透传数据() {
        let upstream = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let upstream_thread = thread::spawn(move || {
            let (mut sock, _) = upstream.accept().unwrap();
            sock.set_nonblocking(false).unwrap();
            let _ = sock.set_read_timeout(Some(Duration::from_secs(5)));
            let header = read_header(&mut sock).expect("上游应收到 CONNECT 请求");
            assert!(header.starts_with("CONNECT 1.1.1.1:443 HTTP/1.1"), "{header}");
            sock.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .unwrap();
            let mut buf = [0u8; 4];
            sock.read_exact(&mut buf).unwrap();
            sock.write_all(&buf).unwrap();
        });
        let proxy = DohProxy::start(None, Some(("127.0.0.1".into(), upstream_port))).unwrap();
        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, proxy.port)).unwrap();
        client.set_nonblocking(false).unwrap();
        let _ = client.set_read_timeout(Some(Duration::from_secs(10)));
        client
            .write_all(b"CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1:443\r\n\r\n")
            .unwrap();
        let response = read_header(&mut client).expect("代理应返回 200 响应头");
        assert!(
            response.starts_with("HTTP/1.1 200 Connection Established"),
            "{response}"
        );
        client.write_all(b"ping").unwrap();
        let mut echo = [0u8; 4];
        client.read_exact(&mut echo).unwrap();
        assert_eq!(&echo, b"ping");
        drop(client);
        upstream_thread.join().unwrap();
        proxy.shutdown();
    }
}
