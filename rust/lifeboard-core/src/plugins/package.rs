//! `.jsplugin` 包读取与 manifest 校验（Phase 4.3/4.4）。
//!
//! 包是 ZIP（`manifest.json` 在包根）。manifest 没有任何系统级保证，
//! 因此每个字段都校验：非法值明确拒载，不静默退化成默认值。
//! 内容哈希与 Kotlin `JsPluginManifest.computeContentHash` 同一算法：
//! 文件名排序后依次喂 `path\0content\0`，**不含 manifest.json 自身**。

use crate::plugins::lifecycle::PluginLifecycle;
use serde_json::{Map, Value};
use sha2::Digest;
use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;

/// 指标声明。
#[derive(Debug, Clone, PartialEq)]
pub struct MetricSpec {
    pub metric_key: String,
    pub bucket: String,
    pub display_name: String,
    pub unit: String,
    pub aggregate: String,
}

/// 凭据槽位声明。
#[derive(Debug, Clone, PartialEq)]
pub struct CredentialSpec {
    pub name: String,
    pub display_name: String,
    pub required: bool,
    pub secret: bool,
}

/// manifest.json 的强类型视图。
#[derive(Debug, Clone, PartialEq)]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub version_code: i64,
    pub api_version: i64,
    pub entry: String,
    pub lifecycle: PluginLifecycle,
    /// manifest 是否**显式声明**了 `lifecycle`：只有显式声明才允许自动回收。
    pub lifecycle_declared: bool,
    pub idle_timeout_sec: u32,
    pub metrics: Vec<MetricSpec>,
    pub credential_spec: Vec<CredentialSpec>,
    pub pinned_ca_sha256: Option<String>,
    pub http_allowlist: Vec<String>,
    /// `web.external`：外部网页入口（本机/私网），存在时沉浸页按它加载且**不挂沙箱**。
    pub web_external: Option<String>,
    pub requires: Vec<String>,
    pub description: Option<String>,
    pub author: Option<String>,
    pub homepage: Option<String>,
    pub default_tab_name: Option<String>,
}

/// `pinnedCaSha256` 的哨兵值：指纹由运行时提供。
pub const PINNED_CA_RUNTIME: &str = "runtime";

/// 一个已读取的插件包。
#[derive(Debug, Clone)]
pub struct PluginPackage {
    pub manifest: PluginManifest,
    /// 模块名 → 源码。仅包根 `.js`，`web/` 下的网页资源不进 QuickJS 模块图。
    pub modules: Vec<(String, String)>,
    /// 所有文件（含 web 资源），用于计算内容哈希。
    pub content_hash: String,
}

impl PluginManifest {
    /// 解析 manifest；任何必需字段缺失或非法都返回可展示的原因。
    pub fn parse(json: &str) -> Result<Self, String> {
        let root: Value =
            serde_json::from_str(json).map_err(|_| "manifest.json 不是合法 JSON".to_string())?;
        let object = root
            .as_object()
            .ok_or_else(|| "manifest.json 顶层必须是对象".to_string())?;

        let id = text(object, "id").trim().to_string();
        if id.is_empty() {
            return Err("manifest 缺少 id".to_string());
        }
        if id.contains(':') {
            return Err(format!("manifest id 不能包含 ':'（当前为 \"{id}\"）"));
        }
        let name = if text(object, "name").trim().is_empty() {
            id.clone()
        } else {
            text(object, "name").to_string()
        };
        let version = if text(object, "version").trim().is_empty() {
            "0.0.0".to_string()
        } else {
            text(object, "version").to_string()
        };
        let version_code = object
            .get("versionCode")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .max(0);
        let api_version = object.get("apiVersion").and_then(Value::as_i64).unwrap_or(0);
        let entry = if text(object, "entry").trim().is_empty() {
            "main.js".to_string()
        } else {
            text(object, "entry").trim().to_string()
        };
        if entry.starts_with('/') || entry.contains("..") {
            return Err(format!("入口路径非法：\"{entry}\"（不能是绝对路径或含 ..）"));
        }

        let lifecycle_raw = text(object, "lifecycle");
        let lifecycle_declared = !lifecycle_raw.trim().is_empty();
        let lifecycle = PluginLifecycle::parse(Some(lifecycle_raw)).ok_or_else(|| {
            format!(
                "manifest lifecycle 取值非法：\"{lifecycle_raw}\"，应为 onDemand / sessionScoped / resident"
            )
        })?;
        let idle_timeout_sec = object
            .get("idleTimeoutSec")
            .and_then(Value::as_i64)
            .unwrap_or(PluginLifecycle::DEFAULT_IDLE_SECONDS as i64)
            .clamp(
                PluginLifecycle::MIN_IDLE_SECONDS as i64,
                PluginLifecycle::MAX_IDLE_SECONDS as i64,
            ) as u32;

        let mut allowlist = Vec::new();
        if let Some(items) = object.get("httpAllowlist").and_then(Value::as_array) {
            for (index, item) in items.iter().enumerate() {
                let raw = item.as_str().unwrap_or("").trim();
                if raw.is_empty() {
                    return Err(format!("httpAllowlist 第 {} 项为空", index + 1));
                }
                let normalized = normalize_allowlist_entry(raw)
                    .ok_or_else(|| format!("httpAllowlist 只接受域名或 *.域名，当前为 \"{raw}\""))?;
                if !allowlist.contains(&normalized) {
                    allowlist.push(normalized);
                }
            }
        }

        let web_external = parse_web_external(object.get("web"))?;

        let pinned_ca_sha256 = match text(object, "pinnedCaSha256").trim() {
            "" => None,
            value if value.eq_ignore_ascii_case(PINNED_CA_RUNTIME) => {
                Some(PINNED_CA_RUNTIME.to_string())
            }
            value => Some(normalize_fingerprint(value).ok_or_else(|| {
                format!("pinnedCaSha256 不是合法的 SHA-256 指纹：\"{value}\"")
            })?),
        };

        let requires = object
            .get("requires")
            .and_then(Value::as_array)
            .map(|items| {
                let mut list = Vec::new();
                for item in items {
                    let value = item.as_str().unwrap_or("").trim();
                    if !value.is_empty() && !list.contains(&value.to_string()) {
                        list.push(value.to_string());
                    }
                }
                list
            })
            .unwrap_or_default();

        Ok(Self {
            id,
            name,
            version,
            version_code,
            api_version,
            entry,
            lifecycle,
            lifecycle_declared,
            idle_timeout_sec,
            metrics: parse_metrics(object.get("metrics")),
            credential_spec: parse_credentials(object.get("credentialSpec")),
            pinned_ca_sha256,
            http_allowlist: allowlist,
            web_external,
            requires,
            description: optional_text(object, "description"),
            author: optional_text(object, "author"),
            homepage: optional_text(object, "homepage"),
            default_tab_name: optional_text(object, "defaultTabName"),
        })
    }
}

/// `web.external`：外部网页入口。
///
/// 这条地址进的是**不挂 sandbox** 的 iframe（见 `SurfaceHost`），页面因此拥有
/// 自己的 origin：Cookie、localStorage、登录态全归那个站点，宿主也注入不进引导
/// 脚本、接不上桥。所以只接受 http/https，且主机必须是本机或私网——
/// 一旦放开公网，插件就能把任意站点塞进沉浸页，用户以为在用自己的插件，
/// 实际看的是别人家的网站。
pub fn parse_web_external(web: Option<&Value>) -> Result<Option<String>, String> {
    let Some(web) = web else {
        return Ok(None);
    };
    let Some(object) = web.as_object() else {
        return Err("manifest 的 web 必须是对象".to_string());
    };
    let raw = object
        .get("external")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if raw.is_empty() {
        return Ok(None);
    }
    let url = url::Url::parse(raw)
        .map_err(|_| format!("web.external 不是合法网址：\"{raw}\"（要带 http:// 或 https://）"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("web.external 只接受 http/https，当前为 \"{}\"", url.scheme()));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("web.external 不能带用户名或密码".to_string());
    }
    let host = url.host_str().unwrap_or("");
    if !is_private_host(host) {
        return Err(format!(
            "web.external 只接受本机或私网主机（localhost / 127.0.0.1 / 10.* / 172.16-31.* / 192.168.*），当前为 \"{host}\""
        ));
    }
    Ok(Some(raw.to_string()))
}

/// 本机 / 私网判定。刻意**不含** 169.254.*（链路本地，云上常是元数据端点）。
fn is_private_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(v4)) => v4.is_loopback() || v4.is_private(),
        Ok(std::net::IpAddr::V6(v6)) => v6.is_loopback(),
        Err(_) => false,
    }
}

/// 规范化一条白名单条目：只接受主机名或 `*.子域`，不接受协议/端口/路径。
pub fn normalize_allowlist_entry(raw: &str) -> Option<String> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    let normalized = value.to_lowercase();
    if normalized.contains('/')
        || normalized.contains(':')
        || normalized.contains(' ')
        || normalized.contains('?')
    {
        return None;
    }
    if normalized.starts_with("*.") && normalized.len() <= 2 {
        return None;
    }
    Some(normalized)
}

/// 规范化 CA 指纹：64 位十六进制，允许带冒号分隔，统一小写。
pub fn normalize_fingerprint(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|value| *value != ':' && !value.is_whitespace())
        .map(|value| value.to_ascii_lowercase())
        .collect();
    if cleaned.len() != 64 || !cleaned.chars().all(|value| value.is_ascii_hexdigit()) {
        return None;
    }
    Some(cleaned)
}

/// 读取插件包：目录（开发态）或 `.jsplugin`（ZIP）。
pub fn load(path: &Path) -> Result<PluginPackage, String> {
    if path.is_dir() {
        load_dir(path)
    } else {
        load_zip(path)
    }
}

/// 从目录加载（开发态：`js-plugins/dsh` 这类布局）。
///
/// 收集规则与 ZIP 模式同一份（[`is_safe_entry_name`] + [`is_packaged_entry`]），
/// 保证「目录直接加载」与「打成包后加载」算出同一个内容哈希。
pub fn load_dir(root: &Path) -> Result<PluginPackage, String> {
    let manifest_path = root.join("manifest.json");
    let manifest_text = std::fs::read_to_string(&manifest_path)
        .map_err(|error| format!("读取 manifest.json 失败：{error}"))?;
    let manifest = PluginManifest::parse(&manifest_text)?;

    let mut files = BTreeMap::new();
    collect_dir(root, root, &mut files)?;
    files.insert("manifest.json".to_string(), manifest_text.into_bytes());

    Ok(build_package(manifest, files))
}

/// 从 `.jsplugin`（ZIP）加载。
///
/// 与 Kotlin `DesktopPluginFileSystem.readArchive` 一致：不安全路径与非打包条目
/// 直接跳过，不进内存、不参与哈希。
pub fn load_zip(path: &Path) -> Result<PluginPackage, String> {
    let file = std::fs::File::open(path).map_err(|error| format!("打开插件包失败：{error}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| format!("解析 ZIP 失败：{error}"))?;
    let mut files = BTreeMap::new();
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("读取 ZIP 条目失败：{error}"))?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().to_string();
        if !is_safe_entry_name(&name) || !is_packaged_entry(&name) {
            continue;
        }
        let mut bytes = Vec::new();
        entry
            .read_to_end(&mut bytes)
            .map_err(|error| format!("读取 ZIP 条目 {name} 失败：{error}"))?;
        files.insert(name, bytes);
    }
    let manifest_text = files
        .get("manifest.json")
        .ok_or_else(|| "插件包缺少 manifest.json".to_string())?;
    let manifest_text = String::from_utf8_lossy(manifest_text).into_owned();
    let manifest = PluginManifest::parse(&manifest_text)?;
    Ok(build_package(manifest, files))
}

fn build_package(manifest: PluginManifest, files: BTreeMap<String, Vec<u8>>) -> PluginPackage {
    let mut modules = Vec::new();
    for (name, bytes) in &files {
        if !name.ends_with(".js") || name.starts_with("web/") {
            continue;
        }
        modules.push((name.clone(), String::from_utf8_lossy(bytes).into_owned()));
    }
    let content_hash = content_hash(&files);
    PluginPackage {
        manifest,
        modules,
        content_hash,
    }
}

/// 与 Kotlin `computeContentHash` 一致：按文件名排序，`path\0content\0`，不含 manifest.json。
///
/// 排序按 Kotlin `String.compareTo` 的 UTF-16 码元序（`BTreeMap` 是 UTF-8 字节序，
/// 二者只在 BMP 私用区与增补平面字符混排时不同，这里显式按 UTF-16 排以免分歧）；
/// 路径按 UTF-8 编码喂入，与 Kotlin `String.toByteArray()` 默认编码一致。
pub fn content_hash(files: &BTreeMap<String, Vec<u8>>) -> String {
    let mut entries: Vec<(&String, &Vec<u8>)> = files
        .iter()
        .filter(|(path, _)| path.as_str() != "manifest.json")
        .collect();
    entries.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
    let mut digest = sha2::Sha256::new();
    for (path, bytes) in entries {
        digest.update(path.as_bytes());
        digest.update([0]);
        digest.update(bytes);
        digest.update([0]);
    }
    digest
        .finalize()
        .iter()
        .map(|value| format!("{value:02x}"))
        .collect()
}

/// 允许随包保留的网页资源扩展名（与 Kotlin `PluginFileSystem.WEB_ASSET_EXTENSIONS` 一致）。
const WEB_ASSET_EXTENSIONS: [&str; 14] = [
    "html", "htm", "css", "js", "mjs", "svg", "png", "jpg", "jpeg", "gif", "webp", "woff",
    "woff2", "json",
];

/// 是否属于随包保留的条目：manifest、包根脚本与 `web/**` 静态资源。
///
/// 与 Kotlin `PluginFileSystem.isPackagedEntry` 逐条对应；安装、加载与哈希共用。
pub fn is_packaged_entry(name: &str) -> bool {
    if name == "manifest.json" {
        return true;
    }
    if name.ends_with(".js") && !name.starts_with("web/") {
        return true;
    }
    if !name.starts_with("web/") {
        return false;
    }
    // Kotlin `substringAfterLast('.', "")`：没有点时扩展名为空
    let extension = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_lowercase())
        .unwrap_or_default();
    WEB_ASSET_EXTENSIONS.contains(&extension.as_str())
}

/// 条目路径是否安全（与 Kotlin `PluginFileSystem.isSafeEntryName` 一致）：
/// 拒绝空白、绝对路径、任何 `..` 与冒号。
pub fn is_safe_entry_name(name: &str) -> bool {
    !name.trim().is_empty()
        && !name.starts_with('/')
        && !name.starts_with('\\')
        && !name.contains("..")
        && !name.contains(':')
}

fn collect_dir(
    root: &Path,
    dir: &Path,
    out: &mut BTreeMap<String, Vec<u8>>,
) -> Result<(), String> {
    for entry in std::fs::read_dir(dir).map_err(|error| format!("读取目录失败：{error}"))? {
        let entry = entry.map_err(|error| format!("读取目录项失败：{error}"))?;
        let path = entry.path();
        let name = path
            .strip_prefix(root)
            .map_err(|_| "路径越界".to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if path.is_dir() {
            // 源码/调试/依赖目录不是插件包内容
            if matches!(name.as_str(), "src" | "types" | "node_modules" | "_debug") {
                continue;
            }
            collect_dir(root, &path, out)?;
        } else if is_safe_entry_name(&name) && is_packaged_entry(&name) {
            let bytes =
                std::fs::read(&path).map_err(|error| format!("读取 {name} 失败：{error}"))?;
            out.insert(name, bytes);
        }
    }
    Ok(())
}

fn text<'a>(object: &'a Map<String, Value>, key: &str) -> &'a str {
    object.get(key).and_then(Value::as_str).unwrap_or("")
}

fn optional_text(object: &Map<String, Value>, key: &str) -> Option<String> {
    let value = text(object, key).trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

fn parse_metrics(value: Option<&Value>) -> Vec<MetricSpec> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let object = item.as_object()?;
                    let metric_key = text(object, "metricKey").trim();
                    if metric_key.is_empty() {
                        return None;
                    }
                    Some(MetricSpec {
                        metric_key: metric_key.to_string(),
                        bucket: text(object, "bucket").to_string(),
                        display_name: text(object, "displayName").to_string(),
                        unit: text(object, "unit").to_string(),
                        aggregate: text(object, "aggregate").to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_credentials(value: Option<&Value>) -> Vec<CredentialSpec> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let object = item.as_object()?;
                    let name = text(object, "name").trim();
                    if name.is_empty() {
                        return None;
                    }
                    Some(CredentialSpec {
                        name: name.to_string(),
                        display_name: text(object, "displayName").to_string(),
                        required: object.get("required").and_then(Value::as_bool).unwrap_or(false),
                        secret: object.get("secret").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 解析真实_manifest_并保留声明信息() {
        let json = r#"{
            "id": "com.lifeboard.plugin.dsh",
            "name": "DSH 远程对话",
            "version": "2.2.0",
            "versionCode": 35,
            "apiVersion": 5,
            "entry": "main.js",
            "lifecycle": "onDemand",
            "pinnedCaSha256": "runtime",
            "metrics": [
                { "metricKey": "TURN_DONE", "bucket": "COUNT", "displayName": "完成轮次", "unit": "轮", "aggregate": "sum" }
            ],
            "credentialSpec": [
                { "name": "gateway-pairing", "displayName": "网关配对", "required": false, "secret": true }
            ]
        }"#;
        let manifest = PluginManifest::parse(json).unwrap();
        assert_eq!(manifest.id, "com.lifeboard.plugin.dsh");
        assert_eq!(manifest.lifecycle, PluginLifecycle::OnDemand);
        assert!(manifest.lifecycle_declared);
        assert_eq!(manifest.pinned_ca_sha256.as_deref(), Some("runtime"));
        assert_eq!(manifest.metrics[0].metric_key, "TURN_DONE");
        assert!(manifest.credential_spec[0].secret);
    }

    #[test]
    fn 外部网页入口只收本机与私网() {
        let parsed = |json: &str| PluginManifest::parse(json).map(|m| m.web_external);
        assert_eq!(
            parsed(r#"{"id":"a","web":{"external":"http://127.0.0.1:3000/"}}"#).unwrap().as_deref(),
            Some("http://127.0.0.1:3000/")
        );
        assert_eq!(
            parsed(r#"{"id":"a","web":{"external":"https://192.168.1.14:3000/x?y=1"}}"#)
                .unwrap()
                .as_deref(),
            Some("https://192.168.1.14:3000/x?y=1")
        );
        // 不声明时为空
        assert_eq!(parsed(r#"{"id":"a"}"#).unwrap(), None);
        // 公网域名、非 http、带凭据、云元数据地址、web 不是对象：一律拒载
        assert!(parsed(r#"{"id":"a","web":{"external":"https://music.example.com/"}}"#).is_err());
        assert!(parsed(r#"{"id":"a","web":{"external":"file:///c:/x.html"}}"#).is_err());
        assert!(parsed(r#"{"id":"a","web":{"external":"http://u:p@127.0.0.1:1/"}}"#).is_err());
        assert!(parsed(r#"{"id":"a","web":{"external":"http://169.254.169.254/"}}"#).is_err());
        assert!(parsed(r#"{"id":"a","web":[]}"#).is_err());
    }

    #[test]
    fn 非法字段明确拒载() {
        assert!(PluginManifest::parse(r#"{"id":"a:b"}"#).is_err());
        assert!(PluginManifest::parse(r#"{"id":"a","lifecycle":"residentt"}"#).is_err());
        assert!(PluginManifest::parse(r#"{"id":"a","entry":"../x.js"}"#).is_err());
        assert!(PluginManifest::parse(r#"{"id":"a","httpAllowlist":["https://x.com"]}"#).is_err());
        assert!(PluginManifest::parse(r#"{"id":"a","pinnedCaSha256":"zz"}"#).is_err());
        // 未声明 lifecycle 时，缺省合法但 lifecycleDeclared = false
        let manifest = PluginManifest::parse(r#"{"id":"a"}"#).unwrap();
        assert!(!manifest.lifecycle_declared);
        assert_eq!(manifest.lifecycle, PluginLifecycle::OnDemand);
    }

    #[test]
    fn 白名单与指纹规范化() {
        assert_eq!(normalize_allowlist_entry(" *.Example.com "), Some("*.example.com".into()));
        assert_eq!(normalize_allowlist_entry("example.com:8443"), None);
        let raw = "AB:CD".to_string() + &"ef".repeat(30);
        assert_eq!(normalize_fingerprint(&raw), Some("abcd".to_string() + &"ef".repeat(30)));
    }

    #[test]
    fn 打包条目过滤与_kotlin_规则一致() {
        assert!(is_packaged_entry("manifest.json"));
        assert!(is_packaged_entry("main.js"));
        assert!(is_packaged_entry("lib/util.js"));
        assert!(is_packaged_entry("web/index.html"));
        assert!(is_packaged_entry("web/app.JS"));
        assert!(is_packaged_entry("web/img/logo.PNG"));
        assert!(!is_packaged_entry("README.md"));
        assert!(!is_packaged_entry("main.ts"));
        assert!(!is_packaged_entry("web/run.exe"));
        assert!(!is_packaged_entry("web/noext"));
        assert!(!is_packaged_entry("assets/a.png"));
        for bad in ["", " ", "/abs.js", "\\abs.js", "../x.js", "a/../b.js", "C:x.js"] {
            assert!(!is_safe_entry_name(bad), "{bad:?} 不应通过");
        }
    }

    /// 已知答案：与 Kotlin `computeContentHash` 同一拼接方式，
    /// 由独立实现（.NET SHA256 对 `main.js\0a\0web/index.html\0b\0` 的 UTF-8 字节）算出。
    #[test]
    fn 内容哈希与独立实现的已知答案一致() {
        let mut files = BTreeMap::new();
        files.insert("web/index.html".to_string(), b"b".to_vec());
        files.insert("main.js".to_string(), b"a".to_vec());
        files.insert("manifest.json".to_string(), b"{}".to_vec());
        assert_eq!(
            content_hash(&files),
            "96a7d8e77ab1506e216f1c0a90b6ed333a5c2b1753dc9b20560a0a5b073132cd"
        );
    }

    #[test]
    fn 排序按_utf16_码元而不是_utf8_字节() {
        // U+FF61（BMP 高位）与 U+1F600（增补平面）：UTF-8 字节序与 UTF-16 码元序相反
        let bmp = "\u{FF61}.js".to_string();
        let astral = "\u{1F600}.js".to_string();
        assert!(bmp.as_bytes() < astral.as_bytes());
        assert!(astral.encode_utf16().lt(bmp.encode_utf16()));

        let mut files = BTreeMap::new();
        files.insert(bmp.clone(), b"1".to_vec());
        files.insert(astral.clone(), b"2".to_vec());
        // 期望：按 UTF-16 序 astral 在前
        let mut digest = sha2::Sha256::new();
        for (path, bytes) in [(&astral, b"2"), (&bmp, b"1")] {
            digest.update(path.as_bytes());
            digest.update([0]);
            digest.update(bytes);
            digest.update([0]);
        }
        let expected: String = digest.finalize().iter().map(|v| format!("{v:02x}")).collect();
        assert_eq!(content_hash(&files), expected);
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("lb-package-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 同一份内容：ZIP 带杂项条目、目录带杂项文件，两种模式哈希必须相同，
    /// 且等于只含打包条目时的哈希（杂项不参与）。
    #[test]
    fn 目录与_zip_两种模式只按打包条目计算哈希() {
        use std::io::Write;
        let manifest = r#"{"id":"demo","entry":"main.js"}"#;
        let packaged: [(&str, &[u8]); 4] = [
            ("manifest.json", manifest.as_bytes()),
            ("main.js", b"export const a = 1;"),
            ("web/index.html", b"<html></html>"),
            ("web/style.css", b"body{}"),
        ];
        let extras: [(&str, &[u8]); 3] = [
            ("README.md", b"doc"),
            ("web/tool.exe", b"MZ"),
            ("notes.txt", b"x"),
        ];

        // 目录模式
        let dir = temp_dir("dir");
        for (name, bytes) in packaged.iter().chain(extras.iter()) {
            let path = dir.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, bytes).unwrap();
        }
        let from_dir = load_dir(&dir).unwrap();

        // ZIP 模式（含不安全条目，必须被跳过）
        let zip_root = temp_dir("zip");
        let zip_path = zip_root.join("demo.jsplugin");
        let mut writer = zip::ZipWriter::new(std::fs::File::create(&zip_path).unwrap());
        let options = zip::write::SimpleFileOptions::default();
        for (name, bytes) in extras.iter().chain(packaged.iter()) {
            writer.start_file(*name, options).unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.start_file("../evil.js", options).unwrap();
        writer.write_all(b"evil").unwrap();
        writer.finish().unwrap();
        let from_zip = load_zip(&zip_path).unwrap();

        let mut only_packaged = BTreeMap::new();
        for (name, bytes) in packaged {
            only_packaged.insert(name.to_string(), bytes.to_vec());
        }
        let expected = content_hash(&only_packaged);
        assert_eq!(from_dir.content_hash, expected, "目录模式混入了非打包条目");
        assert_eq!(from_zip.content_hash, expected, "ZIP 模式混入了非打包条目");
        assert!(from_zip.modules.iter().all(|(name, _)| name == "main.js"));

        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(zip_root);
    }
}
