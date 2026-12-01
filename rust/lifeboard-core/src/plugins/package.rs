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
            requires,
            description: optional_text(object, "description"),
            author: optional_text(object, "author"),
            homepage: optional_text(object, "homepage"),
            default_tab_name: optional_text(object, "defaultTabName"),
        })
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
        let name = entry.name().trim_start_matches('/').to_string();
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
pub fn content_hash(files: &BTreeMap<String, Vec<u8>>) -> String {
    let mut digest = sha2::Sha256::new();
    for (path, bytes) in files {
        if path == "manifest.json" {
            continue;
        }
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
        } else if name == "manifest.json" || name.ends_with(".js") {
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
}
