//! 插件 HTTP 的出站代理策略。
//!
//! 三档（设置键 `proxy_mode`）：
//! - `system`（默认）：每次请求前实时读取 Windows 系统代理；系统代理关闭时直连
//! - `off`：直连，忽略系统代理与环境变量
//! - `manual`：使用 `proxy_url`（形如 `http://127.0.0.1:7890`）
//!
//! ## 为什么需要这一层
//!
//! `reqwest` 默认会读 `HTTP_PROXY/HTTPS_PROXY` 环境变量。代理软件关闭后
//! 残留的变量会让所有插件请求直接 `tcp connect error 10061`（连接被拒），
//! 且日志里只看到「采集失败」，完全指不到代理。用户又需要能主动选择走代理，
//! 所以把「跟随系统 / 直连 / 手动」做成显式设置，并默认跟随系统。

use lifeboard_core::platform::SettingsStore;
use std::sync::Arc;

pub const MODE_KEY: &str = "proxy_mode";
pub const URL_KEY: &str = "proxy_url";
pub const MODE_SYSTEM: &str = "system";
pub const MODE_OFF: &str = "off";
pub const MODE_MANUAL: &str = "manual";

/// 代理策略：每次请求时现算，设置改动在下一次请求生效。
#[derive(Clone)]
pub struct ProxyPolicy {
    settings: Arc<dyn SettingsStore>,
}

impl ProxyPolicy {
    pub fn new(settings: Arc<dyn SettingsStore>) -> Self {
        Self { settings }
    }

    pub(super) fn http_route(&self, plugin_id: &str) -> Result<super::http_profile::Route, String> {
        super::http_profile::Route::load(self.settings.as_ref(), plugin_id, || self.current(), system_proxy)
    }

    /// 当前应使用的代理地址；`None` 表示直连。
    pub fn current(&self) -> Option<String> {
        match self.settings.get(MODE_KEY).trim() {
            MODE_OFF => None,
            MODE_MANUAL => {
                let url = self.settings.get(URL_KEY);
                let trimmed = url.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(with_scheme(trimmed))
                }
            }
            // 缺省（首次运行 / 老配置）与 system 都实时读系统代理；
            // 未知值也按跟随系统处理，避免一个错字把采集全打死
            MODE_SYSTEM | "" => system_proxy(),
            _ => system_proxy(),
        }
    }
}

fn with_scheme(value: &str) -> String {
    let text = value.trim();
    if text.contains("://") {
        text.to_string()
    } else {
        format!("http://{text}")
    }
}

/// Windows 系统代理（WinINET）。
///
/// 只认 `ProxyEnable=1` 的显式代理；`AutoConfigURL`（PAC）不解析——
/// 解析 PAC 需要执行脚本，风险与收益不成比例。系统代理关闭时返回 `None`，
/// **不用环境变量兜底**：代理软件残留的环境变量正是本问题的来源。
#[cfg(windows)]
pub(crate) fn system_proxy() -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .ok()?;
    let enabled: u32 = key.get_value("ProxyEnable").ok()?;
    if enabled == 0 {
        return None;
    }
    let server: String = key.get_value("ProxyServer").ok()?;
    normalize_proxy_server(&server)
}

#[cfg(not(windows))]
pub(crate) fn system_proxy() -> Option<String> {
    None
}

/// `ProxyServer` 有两种写法：`host:port` 或 `http=h:p;https=h:p`。
fn normalize_proxy_server(raw: &str) -> Option<String> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    if !text.contains('=') {
        return Some(with_scheme(text));
    }
    let mut http: Option<String> = None;
    for part in text.split(';') {
        let Some((kind, value)) = part.split_once('=') else {
            continue;
        };
        if kind.trim().eq_ignore_ascii_case("https") {
            return Some(with_scheme(value));
        }
        if kind.trim().eq_ignore_ascii_case("http") {
            http = Some(value.to_string());
        }
    }
    http.map(|value| with_scheme(&value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct FakeSettings {
        values: Mutex<std::collections::BTreeMap<String, String>>,
    }

    impl FakeSettings {
        fn new(pairs: &[(&str, &str)]) -> Arc<Self> {
            let mut map = std::collections::BTreeMap::new();
            for (key, value) in pairs {
                map.insert((*key).to_string(), (*value).to_string());
            }
            Arc::new(Self {
                values: Mutex::new(map),
            })
        }
    }

    impl SettingsStore for FakeSettings {
        fn get(&self, key: &str) -> String {
            self.values
                .lock()
                .unwrap()
                .get(key)
                .cloned()
                .unwrap_or_default()
        }
        fn put(&self, key: &str, value: &str) {
            self.values
                .lock()
                .unwrap()
                .insert(key.to_string(), value.to_string());
        }
        fn contains(&self, key: &str) -> bool {
            self.values.lock().unwrap().contains_key(key)
        }
    }

    #[test]
    fn 直连与手动模式() {
        let off = ProxyPolicy::new(FakeSettings::new(&[(MODE_KEY, MODE_OFF)]));
        assert_eq!(off.current(), None);

        let manual = ProxyPolicy::new(FakeSettings::new(&[
            (MODE_KEY, MODE_MANUAL),
            (URL_KEY, "127.0.0.1:7890"),
        ]));
        assert_eq!(manual.current().as_deref(), Some("http://127.0.0.1:7890"));

        // 手动但没填地址：按直连处理，避免拼出一个非法代理把请求全打死
        let empty = ProxyPolicy::new(FakeSettings::new(&[(MODE_KEY, MODE_MANUAL)]));
        assert_eq!(empty.current(), None);
    }

    #[test]
    fn 系统代理的两种写法() {
        assert_eq!(
            normalize_proxy_server("127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            normalize_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891").as_deref(),
            Some("http://127.0.0.1:7891")
        );
        assert_eq!(
            normalize_proxy_server("http=127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(normalize_proxy_server("  "), None);
    }
}
