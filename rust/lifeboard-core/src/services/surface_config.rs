//! 沉浸式页面地址配置与测速选优（宿主统一配置）。
//!
//! ## 为什么放在宿主而不是插件
//!
//! 有些插件支持沉浸页，但地址由用户自己部署（局域网后端），插件无从预知。
//! 宿主统一收一份「本站点可用地址」列表，用户在插件详情页填写、可开自动测速，
//! 进入沉浸页时由核心挑一个地址交给前端——插件不必各自实现一套测速逻辑。
//!
//! ## 安全边界
//!
//! 配置里的每个地址都复用 `plugin_page::validate_surface_url` 的校验：
//! 只接受本机/私网 http(s)，拒绝凭据与宿主自身 origin。测速只做 **TCP 连接**，
//! 不发送应用层请求，也不读任何响应内容，因此不会把用户凭据带给候选地址。
//!
//! ## 存储
//!
//! 宿主设置键 `surface.config.<pluginId>`，值为
//! `{"urls":["…"],"preferFastest":true,"backBehavior":"minimize"}`。
//!
//! 配置**参与多设备同步**：同一套后端地址往往在多台设备上都要用（手机与电脑
//! 访问同一个局域网服务）。`SettingsStore` 只能按键读写、没有枚举能力，
//! 所以额外维护一个索引键 [INDEX_KEY]，同步时按索引枚举各插件的配置。

use crate::platform::SettingsStore;
use crate::services::plugin_page;
use serde::{Deserialize, Serialize};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

/// 单个插件最多配置的地址数。
pub const MAX_URLS: usize = 5;

/// 配置键前缀（按插件隔离）。
pub const PREFIX: &str = "surface.config.";

/// 已配置插件的索引键：逗号分隔的 pluginId。
///
/// 只为同步存在——设置存储没有「列出全部键」的能力，导出快照时靠它枚举。
/// 它自身也在 [PREFIX] 之下，因此同样随同步往返。
pub const INDEX_KEY: &str = "surface.config.plugins";

/// 单个地址的探活超时；所有地址并发探测，整体等待不超过这个值。
const PROBE_TIMEOUT_MS: u64 = 1_500;

/// 返回手势在页面首页再次触发时的行为：最小化到应用（默认）或关闭沉浸页。
pub const BACK_MINIMIZE: &str = "minimize";
pub const BACK_CLOSE: &str = "close";

fn default_back_behavior() -> String {
    BACK_MINIMIZE.to_string()
}

/// 设置键（按插件隔离）。
fn key_of(plugin_id: &str) -> String {
    format!("{PREFIX}{plugin_id}")
}

/// 一个插件的沉浸页地址配置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceConfig {
    #[serde(default)]
    pub urls: Vec<String>,
    #[serde(default)]
    pub prefer_fastest: bool,
    /// 进入插件沉浸页后，在首页连续两次返回时的动作：minimize / close
    #[serde(default = "default_back_behavior")]
    pub back_behavior: String,
}

impl Default for SurfaceConfig {
    fn default() -> Self {
        Self {
            urls: Vec::new(),
            prefer_fastest: false,
            back_behavior: default_back_behavior(),
        }
    }
}

impl SurfaceConfig {
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| "{}".to_string())
    }

    pub fn from_json(raw: &str) -> Option<Self> {
        let mut config: Self = serde_json::from_str(raw).ok()?;
        if config.back_behavior != BACK_CLOSE {
            config.back_behavior = BACK_MINIMIZE.to_string();
        }
        Some(config)
    }

    pub fn is_empty(&self) -> bool {
        self.urls.is_empty() && self.back_behavior == BACK_MINIMIZE
    }
}

/// 读取配置；没配置、格式损坏或地址为空都返回 `None`。
pub fn load(settings: Option<&dyn SettingsStore>, plugin_id: &str) -> Option<SurfaceConfig> {
    let store = settings?;
    let key = key_of(plugin_id);
    if !store.contains(&key) {
        return None;
    }
    let config = SurfaceConfig::from_json(&store.get(&key))?;
    if config.is_empty() {
        None
    } else {
        Some(config)
    }
}

/// 保存配置：逐个校验地址、去重并限制数量，全部通过才落盘。
///
/// 返回校验后的配置；`urls` 为空表示清空（之后回退到插件自身声明）。
pub fn save(
    settings: Option<&dyn SettingsStore>,
    plugin_id: &str,
    urls: &[String],
    prefer_fastest: bool,
    back_behavior: &str,
) -> Result<SurfaceConfig, String> {
    let back_behavior = match back_behavior.trim() {
        "" | BACK_MINIMIZE => BACK_MINIMIZE.to_string(),
        BACK_CLOSE => BACK_CLOSE.to_string(),
        other => return Err(format!("不支持的返回手势行为：{other}")),
    };
    let mut cleaned: Vec<String> = Vec::new();
    for raw in urls {
        let value = raw.trim();
        if value.is_empty() {
            continue;
        }
        if plugin_page::validate_surface_url(value, &[]).is_none() {
            return Err(format!(
                "地址不可用：{value}（只接受本机/私网 http(s)，不能带用户名密码）"
            ));
        }
        if !cleaned.iter().any(|item| item == value) {
            cleaned.push(value.to_string());
        }
    }
    if cleaned.len() > MAX_URLS {
        return Err(format!("最多配置 {MAX_URLS} 个地址"));
    }
    let config = SurfaceConfig {
        urls: cleaned,
        prefer_fastest,
        back_behavior,
    };
    let store = settings.ok_or_else(|| "设置存储未装配".to_string())?;
    store.put(&key_of(plugin_id), &config.to_json());
    // 索引只增不减：清空配置也要让其他设备收到「已清空」，所以保留 pluginId。
    // 索引丢了才是真问题——同步时该插件的配置会整条漏传。
    remember(store, plugin_id);
    Ok(config)
}

/// 把 pluginId 记进同步索引（幂等）。
fn remember(store: &dyn SettingsStore, plugin_id: &str) {
    if plugin_id.trim().is_empty() {
        return;
    }
    let mut ids = indexed(store);
    if ids.iter().any(|item| item == plugin_id) {
        return;
    }
    ids.push(plugin_id.to_string());
    store.put(INDEX_KEY, &ids.join(","));
}

/// 读索引里的 pluginId 列表；没有索引时为空。
pub fn indexed(store: &dyn SettingsStore) -> Vec<String> {
    if !store.contains(INDEX_KEY) {
        return Vec::new();
    }
    store
        .get(INDEX_KEY)
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect()
}

/// 导出参与同步的配置项（索引 + 各插件配置）。
///
/// 供同步快照使用：设置存储无法枚举键，只能按索引逐个取。
/// 已不存在的键跳过，避免把空值写进快照覆盖对端。
pub fn synced_entries(store: &dyn SettingsStore) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let ids = indexed(store);
    if !ids.is_empty() {
        out.push((INDEX_KEY.to_string(), ids.join(",")));
    }
    for plugin_id in ids {
        let key = key_of(&plugin_id);
        if store.contains(&key) {
            let value = store.get(&key);
            out.push((key, value));
        }
    }
    out
}

/// 一次地址探活的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeResult {
    pub url: String,
    pub ok: bool,
    /// 连接耗时（毫秒）；失败时是从开始到失败的时间
    pub ms: u64,
}

/// 选中的地址与本次探活明细。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selection {
    pub url: String,
    pub candidates: Vec<ProbeResult>,
    /// 回退原因（例如全部不可达）；正常选中时为 `None`
    pub note: Option<String>,
}

/// 并发探测全部地址；返回顺序与入参一致。
pub fn probe_urls(urls: &[String]) -> Vec<ProbeResult> {
    std::thread::scope(|scope| {
        let handles: Vec<_> = urls
            .iter()
            .map(|url| {
                let url = url.clone();
                scope.spawn(move || probe_one(&url))
            })
            .collect();
        handles
            .into_iter()
            .filter_map(|handle| handle.join().ok())
            .collect()
    })
}

/// TCP 连接一个地址的 host:port，只判断「能否连上」与耗时。
fn probe_one(raw: &str) -> ProbeResult {
    let start = Instant::now();
    let failed = |ms: u64| ProbeResult {
        url: raw.trim().to_string(),
        ok: false,
        ms,
    };
    let Ok(url) = url::Url::parse(raw.trim()) else {
        return failed(0);
    };
    if !matches!(url.scheme(), "http" | "https") {
        return failed(0);
    }
    let Some(host) = url.host_str() else {
        return failed(0);
    };
    let port = url
        .port_or_known_default()
        .unwrap_or(if url.scheme() == "https" { 443 } else { 80 });
    // `(host, port)` 的 ToSocketAddrs 会先做域名解析；解析失败视为不可达
    let Ok(mut addrs) = (host, port).to_socket_addrs() else {
        return failed(start.elapsed().as_millis() as u64);
    };
    let Some(addr) = addrs.next() else {
        return failed(start.elapsed().as_millis() as u64);
    };
    let ok = TcpStream::connect_timeout(&addr, Duration::from_millis(PROBE_TIMEOUT_MS)).is_ok();
    ProbeResult {
        url: raw.trim().to_string(),
        ok,
        ms: start.elapsed().as_millis() as u64,
    }
}

/// 按配置挑一个地址。
///
/// - 关闭自动测速或只有一个地址：直接用第一个合法地址，不探测；
/// - 开启自动测速：并发探测后取最快可达；全部不可达时回退第一个并给出原因。
pub fn select(config: &SurfaceConfig) -> Option<Selection> {
    let urls: Vec<String> = config
        .urls
        .iter()
        .filter(|url| plugin_page::validate_surface_url(url, &[]).is_some())
        .cloned()
        .collect();
    let first = urls.first()?.clone();
    if !config.prefer_fastest || urls.len() == 1 {
        return Some(Selection {
            url: first,
            candidates: Vec::new(),
            note: None,
        });
    }
    let candidates = probe_urls(&urls);
    let best = candidates
        .iter()
        .filter(|item| item.ok)
        .min_by_key(|item| item.ms)
        .cloned();
    Some(match best {
        Some(best) => Selection {
            url: best.url,
            candidates,
            note: None,
        },
        None => Selection {
            url: first,
            candidates,
            note: Some("所有候选地址都不可达，已回退到第一条".to_string()),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemorySettings(Mutex<BTreeMap<String, String>>);

    impl SettingsStore for MemorySettings {
        fn contains(&self, key: &str) -> bool {
            self.0.lock().unwrap().contains_key(key)
        }
        fn get(&self, key: &str) -> String {
            self.0.lock().unwrap().get(key).cloned().unwrap_or_default()
        }
        fn put(&self, key: &str, value: &str) {
            self.0
                .lock()
                .unwrap()
                .insert(key.to_string(), value.to_string());
        }
    }

    #[test]
    fn 保存时校验地址去重并限制数量() {
        let settings = MemorySettings::default();
        let saved = save(
            Some(&settings),
            "com.demo",
            &[
                " http://127.0.0.1:3000/ ".to_string(),
                "http://127.0.0.1:3000/".to_string(),
                "http://192.168.1.8:8080".to_string(),
                String::new(),
            ],
            true,
            BACK_CLOSE,
        )
        .expect("合法地址应保存成功");
        assert_eq!(saved.urls.len(), 2, "重复与空行会被去掉");
        assert!(saved.prefer_fastest);
        assert_eq!(saved.back_behavior, BACK_CLOSE);
        let loaded = load(Some(&settings), "com.demo").expect("应能读回配置");
        assert_eq!(loaded, saved);
    }

    #[test]
    fn 拒绝公网与非http地址() {
        let settings = MemorySettings::default();
        for bad in ["https://example.com/", "file:///c:/x.html", "http://u:p@127.0.0.1:1/"] {
            assert!(
                save(
                    Some(&settings),
                    "com.demo",
                    &[bad.to_string()],
                    false,
                    BACK_MINIMIZE,
                )
                .is_err(),
                "{bad} 应被拒绝"
            );
        }
        assert!(load(Some(&settings), "com.demo").is_none(), "失败的保存不应落盘");
    }

    #[test]
    fn 超过数量上限时拒绝() {
        let settings = MemorySettings::default();
        let urls: Vec<String> = (0..(MAX_URLS + 1))
            .map(|index| format!("http://127.0.0.1:{}", 3000 + index))
            .collect();
        assert!(save(Some(&settings), "com.demo", &urls, false, BACK_MINIMIZE).is_err());
    }

    #[test]
    fn 关闭测速时直接用第一条() {
        let config = SurfaceConfig {
            urls: vec![
                "http://127.0.0.1:1/".to_string(),
                "http://127.0.0.1:2/".to_string(),
            ],
            prefer_fastest: false,
            back_behavior: default_back_behavior(),
        };
        let selection = select(&config).expect("应能选中");
        assert_eq!(selection.url, "http://127.0.0.1:1/");
        assert!(selection.candidates.is_empty(), "关闭测速不应探测");
    }

    /// 拿一个「刚释放、几乎肯定没人监听」的回环端口，避免依赖具体端口号。
    fn dead_url() -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        format!("http://127.0.0.1:{port}/")
    }

    #[test]
    fn 测速选中可达地址() {
        // 真实监听一个回环端口，确保「可达」分支被覆盖
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let reachable = format!("http://127.0.0.1:{port}/");
        let config = SurfaceConfig {
            urls: vec![dead_url(), reachable.clone()],
            prefer_fastest: true,
            back_behavior: default_back_behavior(),
        };
        let selection = select(&config).expect("应能选中");
        assert_eq!(selection.url, reachable);
        assert_eq!(selection.candidates.len(), 2);
        assert!(selection.candidates.iter().any(|item| item.ok));
    }

    #[test]
    fn 全部不可达时回退第一条并给出原因() {
        let first = dead_url();
        let config = SurfaceConfig {
            urls: vec![first.clone(), dead_url()],
            prefer_fastest: true,
            back_behavior: default_back_behavior(),
        };
        let selection = select(&config).expect("回退也要给出地址");
        assert_eq!(selection.url, first);
        assert!(selection.note.is_some());
        assert!(selection.candidates.iter().all(|item| !item.ok));
    }

    #[test]
    fn 只保存返回手势配置也可读回且拒绝非法值() {
        let settings = MemorySettings::default();
        let saved = save(Some(&settings), "com.demo", &[], false, BACK_CLOSE)
            .expect("只有返回手势配置时应保存成功");
        assert_eq!(saved.back_behavior, BACK_CLOSE);
        let loaded = load(Some(&settings), "com.demo").expect("配置不应因无地址被丢弃");
        assert_eq!(loaded.back_behavior, BACK_CLOSE);
        assert!(save(Some(&settings), "com.demo", &[], false, "unknown").is_err());
    }
}
