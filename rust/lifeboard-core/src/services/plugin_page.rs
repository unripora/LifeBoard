//! Surface 页面地址校验与解析快照。
//!
//! 插件运行时给出的地址会进入**不挂 sandbox** 的 iframe：页面拥有自己的 origin，
//! Cookie、登录态都归那个站点。因此这里统一做两件事：
//!
//! 1. 接受本机/私网 http(s)，以及插件 manifest `httpAllowlist` 显式声明的公网域名；
//!    拒绝宿主自身 origin（防止插件把宿主页面伪装成自己的沉浸页）；
//! 2. 为每次 surface 解析登记一份不可变快照，返回不透明 `resolutionId`，
//!    后续 skin 授权与注入只认这份快照，不接受前端再传地址。
//!
//! 快照是有界集合：每次进入/恢复都产生新条目，旧条目按时间淘汰；
//! 插件卸载、停用、覆盖安装与清数据时按插件整体失效。

use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// 最多保留的解析快照条数。进入/恢复会不断产生新条目，旧的只用于当前流程。
const MAX_RESOLUTIONS: usize = 8;

/// 地址长度上限（与插件 manifest 的校验口径一致）。
const MAX_URL_CHARS: usize = 512;

/// 宿主固定保留的 origin：桌面自定义协议与 Android 资源域（含回环 http 宿主页）。
const HOST_ORIGINS: [&str; 4] = [
    "http://127.0.0.1:18412",
    "https://appassets.lifeboard.local",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

/// 一次已验证的 surface 目标。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageTarget {
    pub url: String,
    pub origin: String,
}

/// 一份 surface 解析快照；后续 skin 授权/注入都复用同一份数据。
#[derive(Debug, Clone)]
pub struct PageResolution {
    pub resolution_id: String,
    pub plugin_id: String,
    pub instance_id: String,
    pub url: String,
    pub origin: String,
    pub package_fingerprint: Option<String>,
    pub skin_declaration_digest: Option<String>,
}

static STORE: OnceLock<Mutex<VecDeque<PageResolution>>> = OnceLock::new();
static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn store() -> &'static Mutex<VecDeque<PageResolution>> {
    STORE.get_or_init(|| Mutex::new(VecDeque::new()))
}

/// 校验并规范化 surface 地址。
///
/// 拒绝：非 http/https、带用户名密码、空主机、既非私网又未命中 `allowlist` 的公网主机、
/// 宿主保留 origin（含 `LIFEBOARD_WEB_ORIGIN` 声明的实际开发 origin）。
///
/// `allowlist` 是插件 manifest 的 `httpAllowlist`：私网主机不受它影响；
/// 公网主机必须命中（精确域名或 `*.example.com` 子域通配），才允许进入沉浸页。
/// 这样插件只能打开自己声明过的站点，任意公网 URL 仍会被拒。
pub fn validate_surface_url(raw: &str, allowlist: &[String]) -> Option<PageTarget> {
    let value = raw.trim();
    if value.is_empty() || value.chars().count() > MAX_URL_CHARS {
        return None;
    }
    let url = url::Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let host = url.host_str().filter(|host| !host.is_empty())?;
    let host_allowed = crate::plugins::package::is_private_host(host)
        || crate::proxy::policy::is_host_allowed(host, allowlist);
    if !host_allowed {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    if is_host_origin(&origin) {
        return None;
    }
    Some(PageTarget {
        url: url.to_string(),
        origin,
    })
}

/// 宿主自身 origin 判定：固定保留地址 + 平台显式声明的开发 origin。
fn is_host_origin(origin: &str) -> bool {
    if HOST_ORIGINS.iter().any(|item| item.eq_ignore_ascii_case(origin)) {
        return true;
    }
    let declared = std::env::var("LIFEBOARD_WEB_ORIGIN").unwrap_or_default();
    let declared = declared.trim();
    if declared.is_empty() {
        return false;
    }
    let Ok(url) = url::Url::parse(declared) else {
        return false;
    };
    url.origin()
        .ascii_serialization()
        .eq_ignore_ascii_case(origin)
}

/// 登记一份解析快照，返回 `resolutionId`。
pub fn register(
    plugin_id: &str,
    instance_id: &str,
    target: &PageTarget,
    package_fingerprint: Option<&str>,
    skin_declaration_digest: Option<&str>,
) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let resolution_id = format!("page-{millis:x}-{seq:x}");
    let entry = PageResolution {
        resolution_id: resolution_id.clone(),
        plugin_id: plugin_id.to_string(),
        instance_id: instance_id.to_string(),
        url: target.url.clone(),
        origin: target.origin.clone(),
        package_fingerprint: package_fingerprint.map(str::to_string),
        skin_declaration_digest: skin_declaration_digest.map(str::to_string),
    };
    if let Ok(mut guard) = store().lock() {
        while guard.len() >= MAX_RESOLUTIONS {
            guard.pop_front();
        }
        guard.push_back(entry);
    }
    resolution_id
}

/// 读取快照；不存在或已淘汰返回 `None`。
pub fn get(resolution_id: &str) -> Option<PageResolution> {
    store()
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .iter()
                .find(|item| item.resolution_id == resolution_id)
                .cloned()
        })
}

/// 让某个插件的全部快照失效（卸载、停用、覆盖安装、清数据）。
pub fn invalidate_plugin(plugin_id: &str) {
    if let Ok(mut guard) = store().lock() {
        guard.retain(|item| item.plugin_id != plugin_id);
    }
}

/// 清空全部快照（主文档换代、退出时可以调用）。
pub fn invalidate_all() {
    if let Ok(mut guard) = store().lock() {
        guard.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 只接受本机与私网地址() {
        assert_eq!(
            validate_surface_url("http://127.0.0.1:3000/", &[]).map(|item| item.origin),
            Some("http://127.0.0.1:3000".to_string())
        );
        assert!(validate_surface_url("http://192.168.1.8:8080", &[]).is_some());
        assert!(validate_surface_url("http://localhost:3000", &[]).is_some());
        assert!(validate_surface_url("http://[::1]:3000", &[]).is_some());

        assert!(validate_surface_url("https://example.com", &[]).is_none());
        assert!(validate_surface_url("file:///etc/passwd", &[]).is_none());
        assert!(validate_surface_url("http://user:pass@127.0.0.1:3000", &[]).is_none());
        assert!(validate_surface_url("", &[]).is_none());
    }

    #[test]
    fn 公网地址只有命中白名单才允许() {
        let allow = vec!["linux.do".to_string()];
        assert!(validate_surface_url("https://linux.do", &allow).is_some());
        // 未声明或声明了别的域名：仍然拒绝
        assert!(validate_surface_url("https://linux.do", &[]).is_none());
        assert!(validate_surface_url("https://example.com", &allow).is_none());
        // 私网不受白名单影响
        assert!(validate_surface_url("http://127.0.0.1:3000", &[]).is_some());
        // 通配只匹配子域，不含裸域
        let wildcard = vec!["*.example.com".to_string()];
        assert!(validate_surface_url("https://api.example.com", &wildcard).is_some());
        assert!(validate_surface_url("https://example.com", &wildcard).is_none());
    }

    #[test]
    fn 拒绝宿主保留地址() {
        assert!(validate_surface_url("https://appassets.lifeboard.local/index.html", &[]).is_none());
        assert!(validate_surface_url("http://tauri.localhost/", &[]).is_none());
        // 即使命中白名单，宿主 origin 也必须拒绝
        let allow = vec!["appassets.lifeboard.local".to_string()];
        assert!(
            validate_surface_url("https://appassets.lifeboard.local/index.html", &allow).is_none()
        );
    }

    #[test]
    fn 快照按插件失效且数量有界() {
        let target = validate_surface_url("http://127.0.0.1:3000/", &[]).unwrap();
        invalidate_all();
        let mut ids = Vec::new();
        for _ in 0..(MAX_RESOLUTIONS + 2) {
            ids.push(register("com.demo", "", &target, Some("abc"), None));
        }
        assert!(get(&ids[0]).is_none(), "最早的快照应被淘汰");
        assert!(get(&ids[ids.len() - 1]).is_some());

        let id = register("com.other", "", &target, None, None);
        invalidate_plugin("com.other");
        assert!(get(&id).is_none());
        invalidate_all();
    }
}
