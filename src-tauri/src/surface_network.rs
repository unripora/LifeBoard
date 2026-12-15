//! 沉浸页浏览代理策略。
//!
//! 普通 HTTP 与浏览器环境分别管理：这里只把用户选中的网络方案翻译成
//! WebView2 的代理参数和数据目录，不改变插件 HTTP 的连接池。
//! - 未配置或沿用旧设置：网络路线保持旧浏览器行为，但浏览数据仍按插件实例
//!   隔离，避免一个插件继承另一个插件的登录态。
//! - 用户主动选择新方案：每个插件实例使用独立浏览器目录，多个插件共享同一
//!   网络方案时仍隔离各自的浏览数据。
//! - Cloudflare DoH 需要本地回环代理解析，浏览器路线尚未通过门禁，明确拒绝。
use lifeboard_core::platform::SettingsStore;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

use crate::plugins::http_profile::{select_profile, SelectedProfile};

const LEGACY_MODE_KEY: &str = crate::plugins::proxy::MODE_KEY;
const LEGACY_URL_KEY: &str = crate::plugins::proxy::URL_KEY;

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct BrowserRoute {
    pub(crate) proxy: Option<String>,
    pub(crate) direct: bool,
    pub(crate) dedicated: bool,
    /// (方案 ID, 版本, 模式)，仅在用户主动选择方案时出现。
    pub(crate) profile: Option<(String, u64, String)>,
    pub(crate) doh_endpoint: Option<String>,
    pub(crate) upstream_proxy: Option<(String, u16)>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct BrowserSetup {
    /// 按插件实例隔离的浏览数据目录。
    pub(crate) data_dir: Option<PathBuf>,
    /// 传给 WebView2 的完整启动参数。
    pub(crate) args: String,
    /// 生效方案摘要，用于日志与复用判断。
    pub(crate) profile: Option<(String, u64, String)>,
    /// 浏览器是否使用本地 Cloudflare DoH 回环代理。
    pub(crate) uses_doh_proxy: bool,
    pub(crate) doh_endpoint: Option<String>,
    pub(crate) upstream_proxy: Option<(String, u16)>,
}

/// 把选中的方案翻译成浏览器路线。`selected` 为 None 表示未启用新方案。
pub(crate) fn decide_browser_route(
    selected: Option<SelectedProfile>,
    legacy_proxy: Option<String>,
    legacy_direct: bool,
) -> Result<BrowserRoute, String> {
    let Some(profile) = selected else {
        return Ok(BrowserRoute {
            proxy: legacy_proxy,
            direct: legacy_direct,
            dedicated: true,
            profile: None,
            doh_endpoint: None,
            upstream_proxy: None,
        });
    };
    let (proxy, direct) = match profile.mode.as_str() {
        "legacy" => (legacy_proxy, legacy_direct),
        "system" => (None, false),
        "direct" => (None, true),
        "manual" => {
            let host = profile.host.as_deref().ok_or("网络方案缺少代理主机")?;
            let port = profile.port.ok_or("网络方案缺少代理端口")?;
            (Some(format!("http://{host}:{port}")), false)
        }
        "cloudflare" => (None, false),
        _ => return Err("不支持的插件网络方案".into()),
    };
    let doh_endpoint = profile.doh_url;
    let upstream_proxy = if profile.mode == "cloudflare" {
        match (profile.upstream_host, profile.upstream_port) {
            (Some(host), Some(port)) => Some((host, port)),
            _ => None,
        }
    } else {
        None
    };
    Ok(BrowserRoute {
        proxy,
        direct,
        dedicated: true,
        profile: Some((profile.id, profile.revision, profile.mode)),
        doh_endpoint,
        upstream_proxy,
    })
}

/// WebView2 启动参数：保留环境里的调试参数，只覆盖代理相关项。
pub(crate) fn surface_browser_args(proxy: Option<&str>, direct: bool) -> String {
    let mut args: Vec<String> = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
        .map(|value| value.split_whitespace().map(str::to_string).collect())
        .unwrap_or_default();
    if !args.iter().any(|arg| arg == "--no-sandbox") {
        args.push("--no-sandbox".to_string());
    }
    args.retain(|arg| !arg.starts_with("--proxy-server") && arg != "--no-proxy-server");
    if direct {
        args.push("--no-proxy-server".to_string());
    } else if let Some(proxy) = proxy {
        args.push(format!("--proxy-server={proxy}"));
    }
    args.join(" ")
}

/// 旧版全局代理设置，作为「沿用旧设置」与未配置时的浏览器行为。
pub(crate) fn legacy_browser_proxy(settings: &dyn SettingsStore) -> (Option<String>, bool) {
    match settings.get(LEGACY_MODE_KEY).trim() {
        crate::plugins::proxy::MODE_OFF => (None, true),
        crate::plugins::proxy::MODE_MANUAL => {
            let url = settings.get(LEGACY_URL_KEY);
            let url = url.trim();
            if url.is_empty() {
                (None, true)
            } else {
                (Some(normalize_proxy(url)), false)
            }
        }
        _ => (None, false),
    }
}

fn normalize_proxy(value: &str) -> String {
    let value = value.trim();
    if value.contains("://") {
        value.to_string()
    } else {
        format!("http://{value}")
    }
}

/// 把既有的 HTTP 代理地址（`host:port` 或带 `http://`）转成上游 (主机, 端口)。
/// 只接受普通 HTTP 代理，SOCKS 等方案不支持作为上游。
fn proxy_host_port(raw: &str) -> Option<(String, u16)> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    let url = reqwest::Url::parse(&normalize_proxy(text)).ok()?;
    if url.scheme() != "http" {
        return None;
    }
    let host = url
        .host_str()?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let port = url.port().or_else(|| Some(80))?;
    (!host.is_empty()).then_some((host, port))
}

/// 方案未填写上游代理时，沿用既有的出口代理（手动设置或 Windows 系统代理），
/// 避免本地 DoH 代理把原本走代理的浏览器流量强制改成直连。
/// `proxy_mode=off` 明确直连，不继承；缺省与 `system` 行为一致。
fn inherited_upstream(
    settings: Option<&dyn SettingsStore>,
    legacy_proxy: Option<&str>,
) -> Option<(String, u16)> {
    let mode = settings
        .map(|store| store.get(crate::plugins::proxy::MODE_KEY))
        .unwrap_or_default();
    match mode.trim() {
        crate::plugins::proxy::MODE_OFF => None,
        crate::plugins::proxy::MODE_MANUAL => legacy_proxy.and_then(proxy_host_port),
        _ => crate::plugins::proxy::system_proxy()
            .as_deref()
            .and_then(proxy_host_port),
    }
}

/// 按插件 ID 与实例 ID 生成稳定目录，路径中不保留原始标识。
pub(crate) fn browser_profile_dir(base: &Path, plugin_id: &str, instance_id: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(plugin_id.as_bytes());
    hasher.update([0]);
    hasher.update(instance_id.as_bytes());
    base.join("surface-browser").join(format!("{:x}", hasher.finalize()))
}

/// 同一数据目录换参数时，旧 WebView2 环境尚未释放会返回 0x8007139F；
/// 其他错误（参数非法、路径权限等）不在本处重试。
pub(crate) fn retryable_browser_start_error(message: &str) -> bool {
    message.to_ascii_lowercase().contains("8007139f")
}

/// 读取当前设置并计算某个插件实例的沉浸页浏览环境。
pub(crate) fn browser_setup(
    app: &AppHandle,
    plugin_id: &str,
    instance_id: &str,
) -> Result<BrowserSetup, String> {
    let settings = app
        .state::<crate::core_host::HostState>()
        .wait_ready(std::time::Duration::from_millis(500))
        .ok()
        .and_then(|core| core.plugin_registry())
        .map(|registry| registry.settings());
    let surface_enabled = settings
        .as_ref()
        .map(|settings| settings.get("pluginNetworkSurfaceEnabled").trim() != "false")
        .unwrap_or(true);
    let selected = match &settings {
        Some(settings) if surface_enabled => select_profile(settings.as_ref(), plugin_id)?,
        None => None,
        _ => None,
    };
    let (legacy_proxy, legacy_direct) = settings
        .as_ref()
        .map(|settings| legacy_browser_proxy(settings.as_ref()))
        .unwrap_or((None, false));
    let mut route = decide_browser_route(selected, legacy_proxy.clone(), legacy_direct)?;
    let uses_doh_proxy = route
        .profile
        .as_ref()
        .is_some_and(|(_, _, mode)| mode == "cloudflare");
    if uses_doh_proxy && route.upstream_proxy.is_none() {
        route.upstream_proxy = inherited_upstream(settings.as_deref(), legacy_proxy.as_deref());
    }
    let data_dir = if route.dedicated {
        let base = app
            .path()
            .app_local_data_dir()
            .map_err(|error| format!("无法定位应用数据目录：{error}"))?;
        Some(browser_profile_dir(&base, plugin_id, instance_id))
    } else {
        None
    };
    let args = if uses_doh_proxy {
        let dir = data_dir
            .as_deref()
            .ok_or("DoH 代理缺少浏览器数据目录")?;
        let port = crate::surface_doh_proxy::ensure(
            dir,
            route.doh_endpoint.as_deref(),
            route.upstream_proxy.clone(),
        )?;
        surface_browser_args(Some(&format!("http://127.0.0.1:{port}")), false)
    } else {
        surface_browser_args(route.proxy.as_deref(), route.direct)
    };
    Ok(BrowserSetup {
        args,
        data_dir,
        profile: route.profile,
        uses_doh_proxy,
        doh_endpoint: route.doh_endpoint,
        upstream_proxy: route.upstream_proxy,
    })
}

/// 浏览器环境销毁或重建时释放对应数据目录的 DoH 回环监听。
pub(crate) fn release_doh_proxy(setup: &BrowserSetup) {
    if let (true, Some(dir)) = (setup.uses_doh_proxy, setup.data_dir.as_deref()) {
        crate::surface_doh_proxy::release(
            dir,
            setup.doh_endpoint.as_deref(),
            setup.upstream_proxy.clone(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(mode: &str) -> SelectedProfile {
        SelectedProfile {
            id: "p".into(),
            revision: 2,
            mode: mode.into(),
            host: Some("127.0.0.1".into()),
            port: Some(3128),
            doh_url: None,
            upstream_host: None,
            upstream_port: None,
        }
    }

    #[test]
    fn 未配置与旧设置保持原路线() {
        let route = decide_browser_route(None, Some("http://old:8080".into()), false).unwrap();
        assert_eq!(route.proxy.as_deref(), Some("http://old:8080"));
        assert!(!route.direct);
        assert!(route.dedicated, "未启用新方案也必须隔离浏览数据");
        assert!(route.profile.is_none());

        let route = decide_browser_route(None, None, true).unwrap();
        assert_eq!(route.proxy, None);
        assert!(route.direct);
        assert!(route.dedicated);
    }

    #[test]
    fn 五种模式对应路线与独立目录() {
        let legacy = decide_browser_route(Some(profile("legacy")), Some("http://old:8080".into()), false).unwrap();
        assert_eq!(legacy.proxy.as_deref(), Some("http://old:8080"));
        assert!(legacy.dedicated);
        assert_eq!(
            legacy.profile.unwrap(),
            ("p".to_string(), 2, "legacy".to_string())
        );

        let system = decide_browser_route(Some(profile("system")), Some("http://old:8080".into()), true).unwrap();
        assert_eq!(system.proxy, None);
        assert!(!system.direct, "跟随系统不传 --no-proxy-server");
        assert!(system.dedicated);

        let direct = decide_browser_route(Some(profile("direct")), Some("http://old:8080".into()), false).unwrap();
        assert_eq!(direct.proxy, None);
        assert!(direct.direct);
        assert!(direct.dedicated);

        let manual = decide_browser_route(Some(profile("manual")), None, false).unwrap();
        assert_eq!(manual.proxy.as_deref(), Some("http://127.0.0.1:3128"));
        assert!(!manual.direct);
        assert!(manual.dedicated);
    }

    #[test]
    fn cloudflare_方案使用本地回环代理且保持直连标记() {
        let route = decide_browser_route(Some(profile("cloudflare")), Some("http://old:8080".into()), true).unwrap();
        assert_eq!(route.proxy, None);
        assert!(!route.direct);
        assert!(route.dedicated);
        assert_eq!(
            route.profile.unwrap(),
            ("p".to_string(), 2, "cloudflare".to_string())
        );
    }

    #[test]
    fn 参数按模式覆盖旧代理标志() {
        let system = surface_browser_args(None, false);
        assert!(!system.contains("--proxy-server"));
        assert!(!system.contains("--no-proxy-server"));
        assert!(system.contains("--no-sandbox"));
        let direct = surface_browser_args(Some("http://old:8080"), true);
        assert!(direct.contains("--no-proxy-server"));
        assert!(!direct.contains("--proxy-server="));
        let manual = surface_browser_args(Some("http://127.0.0.1:3128"), false);
        assert!(manual.contains("--proxy-server=http://127.0.0.1:3128"));
    }

    #[test]
    fn 数据目录按插件和实例稳定隔离() {
        let base = Path::new("base");
        let a = browser_profile_dir(base, "plugin-a", "default");
        assert_eq!(a, browser_profile_dir(base, "plugin-a", "default"));
        assert_ne!(a, browser_profile_dir(base, "plugin-b", "default"));
        assert_ne!(a, browser_profile_dir(base, "plugin-a", "other"));
        assert_eq!(
            a.parent().unwrap().file_name().unwrap().to_string_lossy(),
            "surface-browser"
        );
        assert!(!a.to_string_lossy().contains("plugin-a"));
    }

    #[test]
    fn 上游代理地址解析只接受普通_http() {
        assert_eq!(
            proxy_host_port("127.0.0.1:7890"),
            Some(("127.0.0.1".to_string(), 7890))
        );
        assert_eq!(
            proxy_host_port("http://proxy.example:8080"),
            Some(("proxy.example".to_string(), 8080))
        );
        assert_eq!(
            proxy_host_port("http://[::1]:7890"),
            Some(("::1".to_string(), 7890))
        );
        assert_eq!(proxy_host_port("http://proxy.example"), Some(("proxy.example".to_string(), 80)));
        assert!(proxy_host_port("socks5://127.0.0.1:1080").is_none());
        assert!(proxy_host_port("  ").is_none());
    }

    struct FakeSettings(std::collections::BTreeMap<String, String>);

    impl SettingsStore for FakeSettings {
        fn get(&self, key: &str) -> String {
            self.0.get(key).cloned().unwrap_or_default()
        }
        fn put(&self, _key: &str, _value: &str) {}
        fn contains(&self, key: &str) -> bool {
            self.0.contains_key(key)
        }
    }

    #[test]
    fn 未填上游代理时按既有手动或系统代理继承并尊重关闭() {
        let mut values = std::collections::BTreeMap::new();
        values.insert("proxy_mode".to_string(), "manual".to_string());
        let manual = FakeSettings(values);
        assert_eq!(
            inherited_upstream(Some(&manual), Some("http://127.0.0.1:7890")),
            Some(("127.0.0.1".to_string(), 7890))
        );

        let mut values = std::collections::BTreeMap::new();
        values.insert("proxy_mode".to_string(), "off".to_string());
        let off = FakeSettings(values);
        assert_eq!(inherited_upstream(Some(&off), Some("http://127.0.0.1:7890")), None);
    }

    #[test]
    fn 只重试浏览器环境尚未释放错误() {
        assert!(retryable_browser_start_error(
            "WebView2 error: WindowsError(HRESULT(0x8007139F))"
        ));
        assert!(retryable_browser_start_error("组或资源的状态不正确 0x8007139f"));
        assert!(!retryable_browser_start_error("WebView2 error: invalid url"));
        assert!(!retryable_browser_start_error("沉浸页地址不合法"));
    }
}
