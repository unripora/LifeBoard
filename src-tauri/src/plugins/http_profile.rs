//! 普通插件 HTTP 方案。每次从一份设置快照计算路线，不改变 WebView、同步或 WebSocket。
use super::http_doh::Mode;
use lifeboard_core::platform::SettingsStore;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const KEY: &str = "pluginNetworkProfiles";
const HTTP_ENABLED_KEY: &str = "pluginNetworkHttpEnabled";
const INVALID: &str = "插件网络方案配置无效，请检查网络设置";
/// 旧 `cloudflare` 方案迁移为 `ech` 时补齐的公共 ECH 入口查询名，保持旧行为不变。
const MIGRATED_ECH_QUERY_NAME: &str = fluxdo_net::ech_dns_policy::CLOUDFLARE_ECH_QUERY_NAME;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    schema: u32,
    profiles: Vec<Profile>,
    // 必须显式传 null 表示不设默认，缺字段属于损坏的配置。
    #[serde(deserialize_with = "Option::deserialize")]
    default_id: Option<String>,
    bindings: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
struct Profile {
    id: String,
    name: String,
    revision: u64,
    mode: String,
    host: Option<String>,
    port: Option<u16>,
    #[serde(rename = "dohUrl")]
    doh_url: Option<String>,
    #[serde(rename = "echQueryName")]
    ech_query_name: Option<String>,
}

fn valid_doh_url(raw: &str) -> bool {
    if raw.len() > 2048 {
        return false;
    }
    match reqwest::Url::parse(raw) {
        Ok(url) => {
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && url.host_str().is_some()
        }
        Err(_) => false,
    }
}

fn valid_host(host: &str) -> bool {
    if host.parse::<std::net::Ipv4Addr>().is_ok() {
        return true;
    }
    // 不允许 URL、凭据、端口、非标准 IPv4 简写或由 URL 解析器改写的主机。
    host.len() <= 253
        && host.split('.').all(|part| {
            (1..=63).contains(&part.len())
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && reqwest::Url::parse(&format!("http://{host}"))
            .ok()
            .and_then(|u| u.domain().map(|d| d.eq_ignore_ascii_case(host)))
            == Some(true)
}

/// 公共 ECH 入口查询名必须是域名，不能是 IP 或带路径的地址。
fn valid_ech_query_name(name: &str) -> bool {
    name.contains('.') && name.parse::<std::net::Ipv4Addr>().is_err() && valid_host(name)
}

impl Profile {
    /// 旧配置里的 `cloudflare` 与 `ech` 等价：迁移模式名并补齐公共 ECH 入口，
    /// 旧 `upstreamHost/upstreamPort` 字段已不再读取（serde 默认丢弃未知字段）。
    fn migrate(&mut self) {
        if self.mode == "cloudflare" {
            self.mode = "ech".to_string();
            if self.ech_query_name.is_none() {
                self.ech_query_name = Some(MIGRATED_ECH_QUERY_NAME.to_string());
            }
        }
    }
}

impl Config {
    fn select(mut self, plugin_id: &str) -> Result<Option<Profile>, String> {
        let mut ids = BTreeSet::new();
        let mut names = BTreeSet::new();
        for p in &mut self.profiles {
            p.migrate();
            if p.id.trim().is_empty() || p.name.trim().is_empty() || p.revision == 0
                || p.revision > i32::MAX as u64 || !names.insert(p.name.trim()) || !ids.insert(&p.id) {
                return Err(INVALID.into());
            }
            match p.mode.as_str() {
                "legacy" | "system" | "direct"
                    if p.doh_url.is_none() && p.ech_query_name.is_none() => (),
                "ech" => {
                    if p.doh_url.as_deref().is_some_and(|url| !valid_doh_url(url)) {
                        return Err(INVALID.into());
                    }
                    if p.ech_query_name.as_deref().is_some_and(|name| !valid_ech_query_name(name)) {
                        return Err(INVALID.into());
                    }
                }
                "manual" if p.doh_url.is_none()
                    && p.ech_query_name.is_none()
                    && p.host.as_deref().is_some_and(valid_host)
                    && p.port.unwrap_or(0) != 0 => (),
                _ => return Err(INVALID.into()),
            }
        }
        if self.schema != 1 || self.bindings.keys().any(|k| k.trim().is_empty())
            || self.default_id.iter().chain(self.bindings.values()).any(|id| !ids.contains(id)) {
            return Err(INVALID.into());
        }
        let selected = self.bindings.get(plugin_id).or(self.default_id.as_ref());
        Ok(self.profiles.into_iter().find(|p| selected == Some(&p.id)))
    }
}

/// 供沉浸页等调用方读取当前插件选中的方案，不触发旧代理或系统代理读取。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SelectedProfile {
    pub(crate) id: String,
    pub(crate) revision: u64,
    pub(crate) mode: String,
    pub(crate) host: Option<String>,
    pub(crate) port: Option<u16>,
    pub(crate) doh_url: Option<String>,
    pub(crate) ech_query_name: Option<String>,
}

pub(crate) fn select_profile(
    settings: &dyn SettingsStore,
    plugin_id: &str,
) -> Result<Option<SelectedProfile>, String> {
    let raw = settings.get(KEY);
    if raw.is_empty() && !settings.contains(KEY) {
        return Ok(None);
    }
    let config = serde_json::from_str::<Config>(&raw).map_err(|_| INVALID)?;
    Ok(config.select(plugin_id)?.map(|p| SelectedProfile {
        id: p.id,
        revision: p.revision,
        mode: p.mode,
        host: p.host,
        port: p.port,
        doh_url: p.doh_url,
        ech_query_name: p.ech_query_name,
    }))
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Route {
    profile: Option<Profile>,
    pub(super) proxy: Option<String>,
    pub(crate) doh_endpoint: Option<String>,
}

impl Route {
    pub(super) fn load(
        settings: &dyn SettingsStore,
        plugin_id: &str,
        legacy: impl FnOnce() -> Option<String>,
        system: impl FnOnce() -> Option<String>,
    ) -> Result<Self, String> {
        // 发布开关关闭时忽略新方案（配置保留），回到旧的三档代理行为。
        let enabled = settings.get(HTTP_ENABLED_KEY).trim() != "false";
        let raw = settings.get(KEY);
        let profile = if !enabled { None } else if raw.is_empty() && !settings.contains(KEY) {
            None
        } else {
            serde_json::from_str::<Config>(&raw).map_err(|_| INVALID)?.select(plugin_id)?
        };
        let proxy = match profile.as_ref().map(|p| p.mode.as_str()) {
            None | Some("legacy") => legacy(),
            Some("system") => system(),
            Some("direct") | Some("ech") => None,
            Some("manual") => {
                let p = profile.as_ref().ok_or(INVALID)?;
                Some(format!("http://{}:{}", p.host.as_deref().ok_or(INVALID)?, p.port.ok_or(INVALID)?))
            }
            _ => return Err(INVALID.into()),
        };
        let doh_endpoint = profile.as_ref().and_then(|item| item.doh_url.clone());
        Ok(Self { profile, proxy, doh_endpoint })
    }

    pub(crate) fn doh_endpoint(&self) -> Option<&str> {
        self.doh_endpoint.as_deref()
    }

    pub(crate) fn ech_query_name(&self) -> Option<&str> {
        self.profile.as_ref().and_then(|p| p.ech_query_name.as_deref())
    }

    pub(super) fn dns<'a>(&self, option: Option<&Value>, url: &'a reqwest::Url, allowed: &[String]) -> Result<Mode<'a>, String> {
        let ech = Value::from("ech");
        let policy = match self.profile.as_ref().map(|p| p.mode.as_str()) {
            None | Some("legacy") => option,
            Some("ech") => Some(&ech),
            _ if option.is_some() => return Err("插件指定的 DoH 与网络方案冲突".into()),
            _ => None,
        };
        Mode::select(policy, url, allowed, self.proxy.is_some())
    }

    pub(super) fn annotate(&self, result: &mut Value) {
        if let Some(profile) = &self.profile {
            result["networkProfileId"] = Value::from(profile.id.as_str());
            result["networkProfileRevision"] = Value::from(profile.revision);
            result["networkMode"] = Value::from(profile.mode.as_str());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    struct MemorySettings(Mutex<BTreeMap<String, String>>);

    impl MemorySettings {
        fn new(raw: Option<&str>) -> Self {
            let mut map = BTreeMap::new();
            if let Some(value) = raw {
                map.insert(KEY.to_string(), value.to_string());
            }
            Self(Mutex::new(map))
        }
    }

    impl SettingsStore for MemorySettings {
        fn get(&self, key: &str) -> String {
            self.0.lock().unwrap().get(key).cloned().unwrap_or_default()
        }

        fn put(&self, key: &str, value: &str) {
            self.0.lock().unwrap().insert(key.to_string(), value.to_string());
        }

        fn contains(&self, key: &str) -> bool {
            self.0.lock().unwrap().contains_key(key)
        }
    }

    fn config(mode: &str, extra: &str) -> String {
        format!(
            r#"{{"schema":1,"defaultId":"p","bindings":{{}},"profiles":[{{"id":"p","revision":3,"name":"测试","mode":"{mode}"{extra}}}]}}"#
        )
    }

    fn load(
        raw: Option<&str>,
        plugin: &str,
        legacy: Option<&str>,
        system: Option<&str>,
    ) -> Result<Route, String> {
        let settings = MemorySettings::new(raw);
        Route::load(
            &settings,
            plugin,
            || legacy.map(str::to_string),
            || system.map(str::to_string),
        )
    }

    #[test]
    fn shared_profile_contract() {
        let cases: Vec<Value> = serde_json::from_str(include_str!(
            "../../../shared/src/desktopTest/resources/network-profiles.json"
        )).unwrap();
        for case in cases {
            let result = serde_json::from_value::<Config>(case["config"].clone())
                .map_err(|_| INVALID.to_string())
                .and_then(|config| config.select(case["plugin"].as_str().unwrap()));
            let actual = match result {
                Ok(profile) => Value::from(profile.map(|p| p.id)),
                Err(_) => Value::from("!invalid"),
            };
            assert_eq!(actual, case["expected"], "{}", case["label"]);
        }
    }

    #[test]
    fn 未配置沿用旧逻辑空值仍报错() {
        let route = load(None, "a", Some("http://old:8080"), Some("http://sys:9090")).unwrap();
        assert!(route.profile.is_none());
        assert_eq!(route.proxy.as_deref(), Some("http://old:8080"));

        assert!(load(Some(""), "a", None, None).is_err());
        assert!(load(Some("{}"), "a", None, None).is_err());
    }

    #[test]
    fn 绑定优先于默认值且各模式使用对应路线() {
        let raw = r#"{"schema":1,"defaultId":"s","bindings":{"a":"c"},"profiles":[
            {"id":"s","revision":1,"name":"系统","mode":"system"},
            {"id":"c","revision":2,"name":"解析","mode":"ech"}]}"#;
        let a = load(Some(raw), "a", Some("http://old:8080"), Some("http://sys:9090")).unwrap();
        assert_eq!(a.profile.unwrap().id, "c");
        assert_eq!(a.proxy, None, "ech 方案强制直连");
        let b = load(Some(raw), "b", Some("http://old:8080"), Some("http://sys:9090")).unwrap();
        assert_eq!(b.profile.unwrap().id, "s");
        assert_eq!(b.proxy.as_deref(), Some("http://sys:9090"));

        let legacy = load(Some(&config("legacy", "")), "a", Some("http://old:8080"), None).unwrap();
        assert_eq!(legacy.proxy.as_deref(), Some("http://old:8080"));
        let direct = load(Some(&config("direct", "")), "a", Some("http://old:8080"), Some("sys")).unwrap();
        assert_eq!(direct.proxy, None);
        let manual = load(
            Some(&config("manual", r#","host":"127.0.0.1","port":3128"#)),
            "a",
            Some("http://old:8080"),
            None,
        ).unwrap();
        assert_eq!(manual.proxy.as_deref(), Some("http://127.0.0.1:3128"));
    }

    #[test]
    fn 旧配置迁移为_ech_并补齐公共入口() {
        let raw = r#"{"schema":1,"defaultId":"p","bindings":{},"profiles":[
            {"id":"p","revision":3,"name":"旧","mode":"cloudflare",
             "dohUrl":"https://dns.example/query","upstreamHost":"127.0.0.1","upstreamPort":7890}]}"#;
        let settings = MemorySettings::new(Some(raw));
        let selected = select_profile(&settings, "a").unwrap().unwrap();
        assert_eq!(selected.mode, "ech");
        assert_eq!(selected.doh_url.as_deref(), Some("https://dns.example/query"));
        assert_eq!(
            selected.ech_query_name.as_deref(),
            Some(MIGRATED_ECH_QUERY_NAME)
        );
        let route = load(Some(raw), "a", None, None).unwrap();
        assert_eq!(route.proxy, None);
        assert_eq!(route.doh_endpoint(), Some("https://dns.example/query"));
    }

    #[test]
    fn 非法公共入口名直接报错() {
        for name in ["", "127.0.0.1", "bad/path.com", "a b.com"] {
            let extra = format!(r#","echQueryName":"{name}""#);
            assert!(load(Some(&config("ech", &extra)), "a", None, None).is_err(), "{name}");
        }
        let ok = load(
            Some(&config("ech", r#","echQueryName":"cloudflare-ech.com""#)),
            "a",
            None,
            None,
        )
        .unwrap();
        assert_eq!(ok.ech_query_name(), Some("cloudflare-ech.com"));
        // 非 ech 模式不允许携带 ECH 字段。
        let bad = load(Some(&config("direct", r#","echQueryName":"cloudflare-ech.com""#)), "a", None, None);
        assert!(bad.is_err());
    }

    #[test]
    fn 旧设置显式参数保留新方案冲突报错() {
        let url = reqwest::Url::parse("https://a.example.org/").unwrap();
        let allowed = vec!["*.example.org".to_string()];
        let ech = Value::from("ech");

        // 未配置方案：沿用旧逻辑，旧代理存在时由代理解析。
        let old_proxy = load(None, "a", Some("http://old:8080"), None).unwrap();
        assert_eq!(
            old_proxy.dns(Some(&ech), &url, &allowed).unwrap(),
            Mode::Proxy
        );
        let old_direct = load(None, "a", None, None).unwrap();
        assert_eq!(
            old_direct.dns(Some(&ech), &url, &allowed).unwrap(),
            Mode::Ech("a.example.org")
        );
        assert_eq!(old_direct.dns(None, &url, &allowed).unwrap(), Mode::Normal);

        // 用户主动选择普通路线时，插件强制 ECH 必须明确失败。
        for mode in ["direct", "system", "manual"] {
            let route = load(
                Some(&config(
                    mode,
                    r#","host":"127.0.0.1","port":3128"#,
                )),
                "a",
                None,
                Some("http://sys:9090"),
            ).unwrap();
            let error = route.dns(Some(&ech), &url, &allowed).unwrap_err();
            assert!(error.contains("冲突"), "{mode}: {error}");
            assert_eq!(route.dns(None, &url, &allowed).unwrap(), Mode::Normal);
        }

        // ECH 方案忽略普通请求的缺省参数并强制解析；不支持的目标直接报错不回退。
        let doh = load(Some(&config("ech", "")), "a", Some("http://old"), None).unwrap();
        assert_eq!(
            doh.dns(None, &url, &allowed).unwrap(),
            Mode::Ech("a.example.org")
        );
        assert!(doh.dns(None, &reqwest::Url::parse("http://a.example.org/").unwrap(), &allowed).is_err());
        assert!(doh.dns(None, &url, &[]).is_err());
    }

    #[test]
    fn 响应输出方案与版本() {
        let route = load(Some(&config("ech", "")), "a", None, None).unwrap();
        let mut result = serde_json::json!({});
        route.annotate(&mut result);
        assert_eq!(result["networkProfileId"], "p");
        assert_eq!(result["networkProfileRevision"], 3);
        assert_eq!(result["networkMode"], "ech");

        let legacy = load(None, "a", None, None).unwrap();
        let mut result = serde_json::json!({});
        legacy.annotate(&mut result);
        assert_eq!(result, serde_json::json!({}));
    }

    #[test]
    fn 读取选中方案供浏览策略使用() {
        assert!(select_profile(&MemorySettings::new(None), "a").unwrap().is_none());
        let raw = r#"{"schema":1,"defaultId":"s","bindings":{"a":"m"},"profiles":[
            {"id":"s","revision":1,"name":"系统","mode":"system"},
            {"id":"m","revision":4,"name":"手动","mode":"manual","host":"127.0.0.1","port":3128}]}"#;
        let settings = MemorySettings::new(Some(raw));
        let a = select_profile(&settings, "a").unwrap().unwrap();
        assert_eq!((a.id.as_str(), a.revision, a.mode.as_str()), ("m", 4, "manual"));
        assert_eq!((a.host.as_deref(), a.port), (Some("127.0.0.1"), Some(3128)));
        let b = select_profile(&settings, "b").unwrap().unwrap();
        assert_eq!((b.id.as_str(), b.mode.as_str()), ("s", "system"));
    }

    #[test]
    fn 发布开关关闭时HTTP回退旧逻辑但配置保留() {
        let raw = config("manual", r#","host":"127.0.0.1","port":3128"#);
        let settings = MemorySettings::new(Some(&raw));
        settings.put(HTTP_ENABLED_KEY, "false");
        let route = Route::load(
            &settings,
            "a",
            || Some("http://old:8080".into()),
            || Some("http://sys:9090".into()),
        ).unwrap();
        assert!(route.profile.is_none());
        assert_eq!(route.proxy.as_deref(), Some("http://old:8080"));
        // 开关关闭期间损坏的新配置不阻断旧逻辑
        settings.put(KEY, "{");
        assert!(Route::load(&settings, "a", || Some("http://old:8080".into()), || None).is_ok());
        // 重新启用后恢复读取已保存配置
        settings.put(HTTP_ENABLED_KEY, "true");
        settings.put(KEY, &raw);
        let route = Route::load(&settings, "a", || None, || None).unwrap();
        assert_eq!(route.profile.unwrap().id, "p");
        assert_eq!(route.proxy.as_deref(), Some("http://127.0.0.1:3128"));
    }
}
