//! `.jsplugin` 包读取与 manifest 校验（Phase 4.3/4.4）。
//!
//! 包是 ZIP（`manifest.json` 在包根）。manifest 没有任何系统级保证，
//! 因此每个字段都校验：非法值明确拒载，不静默退化成默认值。
//! 内容哈希与 Kotlin `JsPluginManifest.computeContentHash` 同一算法：
//! 文件名排序后依次喂 `path\0content\0`，**不含 manifest.json 自身**。

use crate::plugins::lifecycle::PluginLifecycle;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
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

/// `surface.skin`：沉浸页的浏览器皮肤声明（M3）。
///
/// 只描述包内 `surface/` 下的脚本与样式，不含地址；授权按每次解析的具体 origin 单独发放。
/// `digest` 是路径与契约版本的规范化摘要，包摘要另行覆盖皮肤字节。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkinDeclaration {
    pub script: Option<String>,
    pub style: Option<String>,
    /// 规范化声明摘要（sha256 十六进制）。
    pub digest: String,
}

/// `surface.effects`：宿主沉浸页外框的声明式视觉（M8）。
///
/// **只作用于宿主自己的外框控件**，不改插件网页内容，也不参与授权：
/// `blur` 是折叠/关闭按钮的背景模糊，`radius` 是页面外框圆角，`accent` 是控件主题色。
/// 这样它既不能掩盖未授权的注入，也不会覆盖「清理中 / 已阻止」这类状态文案。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SurfaceEffects {
    pub blur: Option<u32>,
    pub radius: Option<u32>,
    pub accent: Option<String>,
}

/// 宿主控件的四个角与隐藏。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SurfaceActionPlacement {
    TopRight,
    TopLeft,
    BottomRight,
    BottomLeft,
    Hidden,
}

impl SurfaceActionPlacement {
    pub fn as_str(&self) -> &'static str {
        match self {
            SurfaceActionPlacement::TopRight => "top-right",
            SurfaceActionPlacement::TopLeft => "top-left",
            SurfaceActionPlacement::BottomRight => "bottom-right",
            SurfaceActionPlacement::BottomLeft => "bottom-left",
            SurfaceActionPlacement::Hidden => "hidden",
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "top-right" => Some(SurfaceActionPlacement::TopRight),
            "top-left" => Some(SurfaceActionPlacement::TopLeft),
            "bottom-right" => Some(SurfaceActionPlacement::BottomRight),
            "bottom-left" => Some(SurfaceActionPlacement::BottomLeft),
            "hidden" => Some(SurfaceActionPlacement::Hidden),
            _ => None,
        }
    }
}

/// `surface.chrome`：宿主 Surface 上折叠/关闭按钮的位置与显隐（M8）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SurfaceChrome {
    pub collapse: Option<SurfaceActionPlacement>,
    pub close: Option<SurfaceActionPlacement>,
}

/// manifest `schedule`：插件声明的后台采集周期。
///
/// 只描述「多久跑一次」，不承载任何动作；宿主按平台能力决定是否执行
/// （Android 注册周期任务，桌面端解析但不后台执行）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduleSpec {
    pub interval_minutes: u32,
    pub requires_network: bool,
}

impl SurfaceEffects {
    /// 下发给前端的 JSON；一个字段都没声明时为 None。
    pub fn to_json(&self) -> Option<Value> {
        if self.blur.is_none() && self.radius.is_none() && self.accent.is_none() {
            return None;
        }
        let mut map = Map::new();
        if let Some(blur) = self.blur {
            map.insert("blur".to_string(), Value::from(blur));
        }
        if let Some(radius) = self.radius {
            map.insert("radius".to_string(), Value::from(radius));
        }
        if let Some(accent) = &self.accent {
            map.insert("accent".to_string(), Value::from(accent.clone()));
        }
        Some(Value::Object(map))
    }
}

impl SurfaceChrome {
    /// 下发给前端的 JSON；未声明时为 None。
    pub fn to_json(&self) -> Option<Value> {
        if self.collapse.is_none() && self.close.is_none() {
            return None;
        }
        let mut map = Map::new();
        if let Some(placement) = self.collapse {
            map.insert(
                "collapse".to_string(),
                Value::from(placement.as_str()),
            );
        }
        if let Some(placement) = self.close {
            map.insert("close".to_string(), Value::from(placement.as_str()));
        }
        Some(Value::Object(map))
    }
}

/// 皮肤契约版本：参与声明摘要，修改注入/授权语义时必须升级。
pub const SKIN_CONTRACT: &str = "contract.surfaceSkin.v1";
/// 单个皮肤文件大小上限。
pub const MAX_SKIN_BYTES: usize = 256 * 1024;
/// 皮肤资源目录。
pub const SURFACE_DIR: &str = "surface/";
/// 插件图标大小上限；超过只忽略图标，不影响包加载。
pub const MAX_LOGO_BYTES: usize = 128 * 1024;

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
    /// `web.external`：外部网页入口（本机/私网，或命中 `httpAllowlist` 的公网域名），
    /// 存在时沉浸页按它加载且**不挂沙箱**。
    pub web_external: Option<String>,
    /// `surface.skin`：沉浸页皮肤声明；未声明时为 `None`。
    pub skin: Option<SkinDeclaration>,
    /// `surface.effects`：宿主外框的声明式视觉；未声明时为默认（全 None）。
    pub surface_effects: SurfaceEffects,
    /// `surface.chrome`：宿主 Surface 上按钮的位置与显隐；未声明时为默认。
    pub surface_chrome: SurfaceChrome,
    /// `schedule`：后台采集周期；未声明时为 `None`。
    pub schedule: Option<ScheduleSpec>,
    pub requires: Vec<String>,
    /// provider 声明的数据集（manifest `datasets`）。
    pub datasets: Vec<DatasetDeclaration>,
    /// consumer 声明的数据集依赖（manifest `consumes`）。
    pub consumes: Vec<DatasetConsumption>,
    /// 可被任务编排调用的动作目录（manifest `actions`）。
    pub actions: Vec<PluginActionDecl>,
    pub description: Option<String>,
    pub author: Option<String>,
    pub homepage: Option<String>,
    pub default_tab_name: Option<String>,
    /// `logo`：包内图标路径（必须在 `web/` 下），供列表与详情按原色渲染。
    pub logo: Option<String>,
}

/// provider 声明要发布的数据集（manifest `datasets`）。
#[derive(Debug, Clone, PartialEq)]
pub struct DatasetDeclaration {
    pub key: String,
    pub schema: i64,
    pub display_name: Option<String>,
    pub retention_days: Option<i64>,
    pub max_records: Option<i64>,
    pub max_record_bytes: Option<i64>,
}

/// consumer 声明要读取的数据集依赖（manifest `consumes`）。
#[derive(Debug, Clone, PartialEq)]
pub struct DatasetConsumption {
    pub provider: String,
    pub key: String,
    pub schema: i64,
}

/// manifest `actions` 中的可调用动作。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginActionDecl {
    pub id: String,
    pub name: String,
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
    /// manifest.json 原始字节的 SHA-256（小写），与 content_hash 一起参与 v26 信任判定。
    pub manifest_digest: String,
    /// manifest.json 原始文本，供 `plugin_package_version.manifest_json` 缓存。
    pub manifest_json: String,
    /// manifest `logo` 指向的图片，已编码成 data URI；未声明或超限时为 `None`。
    pub logo_data_uri: Option<String>,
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
        if entry.starts_with(SURFACE_DIR) {
            return Err(format!(
                "入口路径非法：\"{entry}\"（{SURFACE_DIR} 是浏览器皮肤资源，不能作为插件入口）"
            ));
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

        let web_external = parse_web_external(object.get("web"), &allowlist)?;
        let skin = parse_surface_skin(object.get("surface"))?;
        let surface_effects = parse_surface_effects(object.get("surface"))?;
        let surface_chrome = parse_surface_chrome(object.get("surface"))?;
        let schedule = parse_schedule(object.get("schedule"))?;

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
            skin,
            surface_effects,
            surface_chrome,
            schedule,
            requires,
            datasets: parse_datasets(object.get("datasets"))?,
            consumes: parse_consumes(object.get("consumes"))?,
            actions: parse_actions(object.get("actions"))?,
            description: optional_text(object, "description"),
            author: optional_text(object, "author"),
            homepage: optional_text(object, "homepage"),
            default_tab_name: optional_text(object, "defaultTabName"),
            logo: parse_logo(object)?,
        })
    }
}

/// `logo`：包内图标路径。
///
/// 只允许 `web/` 下的静态资源——那是唯一「原样随包保留、不进 QuickJS 模块图」
/// 的目录，放在别处会在安装时被裁掉。扩展名限定为可渲染位图/矢量图。
fn parse_logo(object: &serde_json::Map<String, Value>) -> Result<Option<String>, String> {
    let raw = object
        .get("logo")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if raw.is_empty() {
        return Ok(None);
    }
    if !raw.starts_with("web/") {
        return Err(format!("logo 必须放在 web/ 下（当前为 \"{raw}\"）"));
    }
    if !is_safe_entry_name(&raw) {
        return Err(format!("logo 路径不安全：\"{raw}\""));
    }
    let extension = raw
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_lowercase())
        .unwrap_or_default();
    if !matches!(extension.as_str(), "svg" | "png" | "jpg" | "jpeg" | "webp" | "gif") {
        return Err(format!(
            "logo 只支持 svg/png/jpg/jpeg/webp/gif（当前为 \".{extension}\"）"
        ));
    }
    Ok(Some(raw))
}

/// `web.external`：外部网页入口。
///
/// 这条地址进的是**不挂 sandbox** 的 iframe（见 `SurfaceHost`），页面因此拥有
/// 自己的 origin：Cookie、localStorage、登录态全归那个站点，宿主也注入不进引导
/// 脚本、接不上桥。所以只接受 http/https，且主机必须是本机/私网，或命中
/// 本 manifest 的 `httpAllowlist`——插件只能打开自己声明过的站点，
/// 不能把任意公网页面塞进沉浸页。
pub fn parse_web_external(
    web: Option<&Value>,
    allowlist: &[String],
) -> Result<Option<String>, String> {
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
    let host_allowed = is_private_host(host)
        || crate::proxy::policy::is_host_allowed(host, allowlist);
    if !host_allowed {
        return Err(format!(
            "web.external 只接受本机/私网主机或 httpAllowlist 声明的域名，当前为 \"{host}\""
        ));
    }
    Ok(Some(raw.to_string()))
}

/// 解析 provider 的数据集声明（manifest `datasets`）。
///
/// 非法声明直接拒载：字段拼错却静默忽略，会让 provider 以为在发布、consumer 永远读不到。
fn parse_datasets(value: Option<&Value>) -> Result<Vec<DatasetDeclaration>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let items = value
        .as_array()
        .ok_or_else(|| "manifest 的 datasets 必须是数组".to_string())?;
    let mut list: Vec<DatasetDeclaration> = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let object = item
            .as_object()
            .ok_or_else(|| format!("datasets 第 {} 项必须是对象", index + 1))?;
        let key = object
            .get("key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if key.is_empty() {
            return Err(format!("datasets 第 {} 项缺少 key", index + 1));
        }
        if key.len() > 128 {
            return Err(format!("datasets 第 {} 项 key 过长（≤128）", index + 1));
        }
        if list.iter().any(|d| d.key == key) {
            return Err(format!("datasets 存在重复 key：\"{key}\""));
        }
        let schema = object.get("schema").and_then(Value::as_i64).unwrap_or(0);
        if schema < 1 {
            return Err(format!("datasets \"{key}\" 的 schema 必须是正整数"));
        }
        let retention_days = parse_positive_int(object, "retentionDays", &key)?;
        let max_records = parse_positive_int(object, "maxRecords", &key)?;
        let max_record_bytes = parse_positive_int(object, "maxRecordBytes", &key)?;
        list.push(DatasetDeclaration {
            key,
            schema,
            display_name: optional_text(object, "displayName"),
            retention_days,
            max_records,
            max_record_bytes,
        });
    }
    Ok(list)
}

fn parse_positive_int(
    object: &Map<String, Value>,
    field: &str,
    key: &str,
) -> Result<Option<i64>, String> {
    match object.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let raw = value
                .as_i64()
                .ok_or_else(|| format!("datasets \"{key}\" 的 {field} 必须是整数"))?;
            if raw < 1 {
                return Err(format!("datasets \"{key}\" 的 {field} 必须为正整数"));
            }
            let maximum = match field {
                "retentionDays" => crate::plugins::dataset::MAX_RETENTION_DAYS,
                "maxRecords" => crate::plugins::dataset::MAX_DATASET_RECORDS,
                "maxRecordBytes" => crate::plugins::dataset::MAX_DATASET_RECORD_BYTES,
                _ => i64::MAX,
            };
            if raw > maximum {
                return Err(format!("datasets \"{key}\" 的 {field} 不能超过 {maximum}"));
            }
            Ok(Some(raw))
        }
    }
}

/// 解析 consumer 的数据集依赖（manifest `consumes`）。
fn parse_consumes(value: Option<&Value>) -> Result<Vec<DatasetConsumption>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let items = value
        .as_array()
        .ok_or_else(|| "manifest 的 consumes 必须是数组".to_string())?;
    let mut list: Vec<DatasetConsumption> = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let object = item
            .as_object()
            .ok_or_else(|| format!("consumes 第 {} 项必须是对象", index + 1))?;
        let provider = object
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if provider.is_empty() {
            return Err(format!("consumes 第 {} 项缺少 provider", index + 1));
        }
        if provider.contains(':') {
            return Err(format!("consumes 第 {} 项 provider 不能包含 ':'", index + 1));
        }
        let key = object
            .get("key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if key.is_empty() {
            return Err(format!("consumes 第 {} 项缺少 key", index + 1));
        }
        let schema = object.get("schema").and_then(Value::as_i64).unwrap_or(0);
        if schema < 1 {
            return Err(format!("consumes 第 {} 项 schema 必须是正整数", index + 1));
        }
        if list.iter().any(|c| c.provider == provider && c.key == key) {
            return Err(format!("consumes 存在重复声明：{provider}/{key}"));
        }
        list.push(DatasetConsumption { provider, key, schema });
    }
    Ok(list)
}

/// 解析 manifest `actions`：任务编排的插件动作目录。
///
/// 只认 `{id, name}`，`id` 必填且唯一；名称缺省时回退为 id，避免空行。
fn parse_actions(value: Option<&Value>) -> Result<Vec<PluginActionDecl>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let items = value
        .as_array()
        .ok_or_else(|| "manifest 的 actions 必须是数组".to_string())?;
    if items.len() > 64 {
        return Err("manifest 的 actions 最多 64 项".to_string());
    }
    let mut list: Vec<PluginActionDecl> = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let object = item
            .as_object()
            .ok_or_else(|| format!("actions 第 {} 项必须是对象", index + 1))?;
        let id = object
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if id.is_empty() {
            return Err(format!("actions 第 {} 项缺少 id", index + 1));
        }
        if list.iter().any(|action| action.id == id) {
            return Err(format!("actions 存在重复动作：{id}"));
        }
        let name = object
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        list.push(PluginActionDecl {
            id: id.clone(),
            name: if name.is_empty() { id } else { name },
        });
    }
    Ok(list)
}

/// 解析 `surface.skin`。
///
/// 结构：`{ "surface": { "skin": { "script"?: "surface/x.js", "style"?: "surface/x.css" } } }`。
/// 至少声明一项；路径必须是 `surface/` 下的规范相对路径，扩展名与字段一致。
/// 文件是否存在、大小是否超限由读包阶段校验（见 [`validate_skin_assets`]）。
pub fn parse_surface_skin(surface: Option<&Value>) -> Result<Option<SkinDeclaration>, String> {
    let Some(surface) = surface else {
        return Ok(None);
    };
    let Some(object) = surface.as_object() else {
        return Err("manifest 的 surface 必须是对象".to_string());
    };
    let Some(skin) = object.get("skin") else {
        return Ok(None);
    };
    let Some(skin) = skin.as_object() else {
        return Err("surface.skin 必须是对象".to_string());
    };
    let script = skin
        .get("script")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| normalize_skin_path(value, "js", "script"))
        .transpose()?;
    let style = skin
        .get("style")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| normalize_skin_path(value, "css", "style"))
        .transpose()?;
    if script.is_none() && style.is_none() {
        return Err("surface.skin 至少需要 script 或 style 之一".to_string());
    }
    let digest = skin_declaration_digest(script.as_deref(), style.as_deref());
    Ok(Some(SkinDeclaration {
        script,
        style,
        digest,
    }))
}

/// 取 `surface` 对象；`surface` 不是对象时报错（与 `parse_surface_skin` 同一口径）。
fn surface_object(surface: Option<&Value>) -> Result<Option<&Map<String, Value>>, String> {
    match surface {
        None => Ok(None),
        Some(value) => value
            .as_object()
            .map(Some)
            .ok_or_else(|| "manifest 的 surface 必须是对象".to_string()),
    }
}

/// 解析 `schedule`；周期收敛到 15–10080 分钟，非法值拒载。
pub fn parse_schedule(value: Option<&Value>) -> Result<Option<ScheduleSpec>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let object = value
        .as_object()
        .ok_or_else(|| "manifest 的 schedule 必须是对象".to_string())?;
    let interval = object
        .get("intervalMinutes")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if !(15..=10_080).contains(&interval) {
        return Err("schedule.intervalMinutes 必须在 15–10080 之间".to_string());
    }
    Ok(Some(ScheduleSpec {
        interval_minutes: interval as u32,
        requires_network: object
            .get("requiresNetwork")
            .and_then(Value::as_bool)
            .unwrap_or(true),
    }))
}

/// 解析 `surface.effects`；缺省字段保持 None，非法值拒载。
pub fn parse_surface_effects(surface: Option<&Value>) -> Result<SurfaceEffects, String> {
    let Some(object) = surface_object(surface)? else {
        return Ok(SurfaceEffects::default());
    };
    let Some(effects) = object.get("effects") else {
        return Ok(SurfaceEffects::default());
    };
    let Some(effects) = effects.as_object() else {
        return Err("surface.effects 必须是对象".to_string());
    };
    let blur = effect_int(effects.get("blur"), "blur", 24)?;
    let radius = effect_int(effects.get("radius"), "radius", 32)?;
    let accent = match effects.get("accent") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            let normalized = text.trim().to_ascii_lowercase();
            if !is_hex_color(&normalized) {
                return Err(format!("surface.effects.accent 必须是 #RRGGBB：\"{text}\""));
            }
            Some(normalized)
        }
        Some(_) => return Err("surface.effects.accent 必须是字符串".to_string()),
    };
    Ok(SurfaceEffects {
        blur,
        radius,
        accent,
    })
}

fn effect_int(value: Option<&Value>, field: &str, max: u32) -> Result<Option<u32>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let number = value
        .as_i64()
        .ok_or_else(|| format!("surface.effects.{field} 必须是整数"))?;
    if number < 0 || number as u64 > u64::from(max) {
        return Err(format!("surface.effects.{field} 必须在 0–{max} 之间"));
    }
    Ok(Some(number as u32))
}

fn is_hex_color(text: &str) -> bool {
    text.len() == 7 && text.starts_with('#') && text[1..].chars().all(|c| c.is_ascii_hexdigit())
}

/// 解析 `surface.chrome`；不允许同时隐藏折叠与关闭（否则触屏用户无法退出）。
pub fn parse_surface_chrome(surface: Option<&Value>) -> Result<SurfaceChrome, String> {
    let Some(object) = surface_object(surface)? else {
        return Ok(SurfaceChrome::default());
    };
    let Some(chrome) = object.get("chrome") else {
        return Ok(SurfaceChrome::default());
    };
    let Some(chrome) = chrome.as_object() else {
        return Err("surface.chrome 必须是对象".to_string());
    };
    let collapse = placement_of(chrome.get("collapse"), "collapse")?;
    let close = placement_of(chrome.get("close"), "close")?;
    if collapse == Some(SurfaceActionPlacement::Hidden)
        && close == Some(SurfaceActionPlacement::Hidden)
    {
        return Err("surface.chrome 不能同时隐藏折叠与关闭按钮".to_string());
    }
    Ok(SurfaceChrome { collapse, close })
}

fn placement_of(
    value: Option<&Value>,
    field: &str,
) -> Result<Option<SurfaceActionPlacement>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let text = value
        .as_str()
        .ok_or_else(|| format!("surface.chrome.{field} 必须是字符串"))?
        .trim();
    SurfaceActionPlacement::parse(text).map(Some).ok_or_else(|| {
        format!(
            "surface.chrome.{field} 取值非法：\"{text}\"（top-right / top-left / bottom-right / bottom-left / hidden）"
        )
    })
}

/// 规范化皮肤路径并校验目录/扩展名。
fn normalize_skin_path(raw: &str, extension: &str, field: &str) -> Result<String, String> {
    if raw.chars().count() > 512 {
        return Err(format!("surface.skin.{field} 路径过长"));
    }
    if raw.contains('\\') || raw.ends_with('/') {
        return Err(format!("surface.skin.{field} 必须是规范相对路径：\"{raw}\""));
    }
    if !is_safe_entry_name(raw) || !raw.starts_with(SURFACE_DIR) {
        return Err(format!(
            "surface.skin.{field} 必须位于 {SURFACE_DIR} 下且不能是绝对路径或含 ..：\"{raw}\""
        ));
    }
    let actual = raw.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase());
    if actual.as_deref() != Some(extension) {
        return Err(format!(
            "surface.skin.{field} 扩展名必须是 .{extension}：\"{raw}\""
        ));
    }
    Ok(raw.to_string())
}

/// 皮肤声明摘要：契约版本 + 规范化路径。
///
/// 只覆盖声明，不覆盖字节；字节变化由包内容摘要（`content_hash`）体现。
pub fn skin_declaration_digest(script: Option<&str>, style: Option<&str>) -> String {
    let mut text = String::from(SKIN_CONTRACT);
    text.push('\n');
    text.push_str("script=");
    text.push_str(script.unwrap_or(""));
    text.push('\n');
    text.push_str("style=");
    text.push_str(style.unwrap_or(""));
    text.push('\n');
    sha2::Sha256::digest(text.as_bytes())
        .iter()
        .map(|value| format!("{value:02x}"))
        .collect()
}

/// 读包后校验皮肤资源：必须存在且不超过单文件上限。
fn validate_skin_assets(
    manifest: &PluginManifest,
    files: &BTreeMap<String, Vec<u8>>,
) -> Result<(), String> {
    let Some(skin) = &manifest.skin else {
        return Ok(());
    };
    for path in [skin.script.as_deref(), skin.style.as_deref()]
        .into_iter()
        .flatten()
    {
        let Some(bytes) = files.get(path) else {
            return Err(format!("manifest 声明的皮肤资源缺失：{path}"));
        };
        if bytes.len() > MAX_SKIN_BYTES {
            return Err(format!(
                "皮肤资源 {path} 超过 {} KiB 上限",
                MAX_SKIN_BYTES / 1024
            ));
        }
    }
    Ok(())
}

/// 本机 / 私网判定。刻意**不含** 169.254.*（链路本地，云上常是元数据端点）。
pub(crate) fn is_private_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    // `Url::host_str()` 对 IPv6 返回带方括号的形式（`[::1]`），直接 parse 会失败
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    match bare.parse::<std::net::IpAddr>() {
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
    validate_skin_assets(&manifest, &files)?;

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
        if files.insert(name.clone(), bytes).is_some() {
            return Err(format!("插件包存在重复条目：{name}"));
        }
    }
    let manifest_text = files
        .get("manifest.json")
        .ok_or_else(|| "插件包缺少 manifest.json".to_string())?;
    let manifest_text = String::from_utf8_lossy(manifest_text).into_owned();
    let manifest = PluginManifest::parse(&manifest_text)?;
    validate_skin_assets(&manifest, &files)?;
    Ok(build_package(manifest, files))
}

fn build_package(manifest: PluginManifest, files: BTreeMap<String, Vec<u8>>) -> PluginPackage {
    let mut modules = Vec::new();
    for (name, bytes) in &files {
        if !name.ends_with(".js") || name.starts_with("web/") || name.starts_with(SURFACE_DIR) {
            continue;
        }
        modules.push((name.clone(), String::from_utf8_lossy(bytes).into_owned()));
    }
    let content_hash = content_hash(&files);
    let manifest_bytes = files
        .get("manifest.json")
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let manifest_digest = sha256_hex(manifest_bytes);
    let manifest_json = String::from_utf8_lossy(manifest_bytes).into_owned();
    let logo_data_uri = logo_data_uri(&manifest, &files);
    PluginPackage {
        manifest,
        modules,
        content_hash,
        manifest_digest,
        manifest_json,
        logo_data_uri,
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = sha2::Sha256::digest(bytes);
    digest.iter().map(|value| format!("{value:02x}")).collect()
}

/// manifest.json 原始字节的 SHA-256（小写），与 Kotlin `manifestDigest` 同口径。
pub fn manifest_digest(manifest_bytes: &[u8]) -> String {
    sha256_hex(manifest_bytes)
}

/// 把 manifest `logo` 指向的文件编码成 data URI。
///
/// 超限或文件缺失都只记一条日志并返回 `None`：图标是展示增强，不该让整个包加载失败。
fn logo_data_uri(
    manifest: &PluginManifest,
    files: &BTreeMap<String, Vec<u8>>,
) -> Option<String> {
    let path = manifest.logo.as_deref()?;
    let Some(bytes) = files.get(path) else {
        eprintln!("[lifeboard-core] 插件 {} 的 logo 文件不存在：{path}", manifest.id);
        return None;
    };
    if bytes.len() > MAX_LOGO_BYTES {
        eprintln!(
            "[lifeboard-core] 插件 {} 的 logo 超过 {}KB（当前 {}KB），已忽略",
            manifest.id,
            MAX_LOGO_BYTES / 1024,
            bytes.len() / 1024
        );
        return None;
    }
    let extension = path.rsplit_once('.').map(|(_, ext)| ext.to_lowercase())?;
    let mime = match extension.as_str() {
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return None,
    };
    Some(format!("data:{mime};base64,{}", BASE64.encode(bytes)))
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

/// 是否属于随包保留的条目：manifest、包根脚本、`web/**` 静态资源与 `surface/**` 皮肤。
///
/// 与 Kotlin `PluginFileSystem.isPackagedEntry` 逐条对应；安装、加载与哈希共用。
pub fn is_packaged_entry(name: &str) -> bool {
    if name == "manifest.json" {
        return true;
    }
    if name.ends_with(".js") && !name.starts_with("web/") && !name.starts_with(SURFACE_DIR) {
        return true;
    }
    if name.starts_with(SURFACE_DIR) {
        // 皮肤只保留脚本与样式：浏览器资源，不进 QuickJS 模块图
        let extension = name
            .rsplit_once('.')
            .map(|(_, ext)| ext.to_lowercase())
            .unwrap_or_default();
        return matches!(extension.as_str(), "js" | "css");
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
    fn 解析_datasets_与_consumes() {
        let provider = PluginManifest::parse(
            r#"{"id":"com.example.p","datasets":[{"key":"bills","schema":1,"retentionDays":30,"maxRecords":5000}]}"#,
        )
        .unwrap();
        assert_eq!(provider.datasets.len(), 1);
        assert_eq!(provider.datasets[0].key, "bills");
        assert_eq!(provider.datasets[0].schema, 1);
        assert_eq!(provider.datasets[0].retention_days, Some(30));
        assert_eq!(provider.datasets[0].max_records, Some(5000));
        assert!(provider.consumes.is_empty());

        let consumer = PluginManifest::parse(
            r#"{"id":"com.example.c","consumes":[{"provider":"com.example.p","key":"bills","schema":1}]}"#,
        )
        .unwrap();
        assert_eq!(consumer.consumes.len(), 1);
        assert_eq!(consumer.consumes[0].provider, "com.example.p");
        assert_eq!(consumer.consumes[0].key, "bills");
        assert!(consumer.datasets.is_empty());
    }

    #[test]
    fn 解析_surface_effects_与_chrome() {
        let manifest = PluginManifest::parse(
            r##"{
                "id": "p",
                "surface": {
                    "effects": { "blur": 8, "radius": 16, "accent": "#4F8CFF" },
                    "chrome": { "collapse": "top-left", "close": "hidden" }
                }
            }"##,
        )
        .unwrap();
        assert_eq!(manifest.surface_effects.blur, Some(8));
        assert_eq!(manifest.surface_effects.radius, Some(16));
        assert_eq!(manifest.surface_effects.accent.as_deref(), Some("#4f8cff"));
        assert_eq!(
            manifest.surface_chrome.collapse,
            Some(SurfaceActionPlacement::TopLeft)
        );
        assert_eq!(
            manifest.surface_chrome.close,
            Some(SurfaceActionPlacement::Hidden)
        );

        let effects = manifest.surface_effects.to_json().unwrap();
        assert_eq!(effects["blur"], serde_json::json!(8));
        assert_eq!(effects["accent"], serde_json::json!("#4f8cff"));
        let chrome = manifest.surface_chrome.to_json().unwrap();
        assert_eq!(chrome["collapse"], serde_json::json!("top-left"));
        assert_eq!(chrome["close"], serde_json::json!("hidden"));
    }

    #[test]
    fn 非法_surface_effects_与_chrome_拒载() {
        for json in [
            r#"{"id":"p","surface":{"effects":{"blur":25}}}"#,
            r#"{"id":"p","surface":{"effects":{"radius":-1}}}"#,
            r##"{"id":"p","surface":{"effects":{"accent":"#fff"}}}"##,
            r#"{"id":"p","surface":{"effects":[]}}"#,
            r#"{"id":"p","surface":{"chrome":{"collapse":"middle"}}}"#,
            r#"{"id":"p","surface":{"chrome":{"collapse":"hidden","close":"hidden"}}}"#,
        ] {
            assert!(PluginManifest::parse(json).is_err(), "{json}");
        }
        let plain = PluginManifest::parse(r#"{"id":"p"}"#).unwrap();
        assert!(plain.surface_effects.to_json().is_none());
        assert!(plain.surface_chrome.to_json().is_none());
    }

    #[test]
    fn 解析_schedule_并拒绝越界周期() {
        let manifest = PluginManifest::parse(
            r#"{"id":"p","schedule":{"intervalMinutes":60,"requiresNetwork":false}}"#,
        )
        .unwrap();
        let schedule = manifest.schedule.expect("应解析出 schedule");
        assert_eq!(schedule.interval_minutes, 60);
        assert!(!schedule.requires_network);

        // 缺省 requiresNetwork 视为 true
        let default_network =
            PluginManifest::parse(r#"{"id":"p","schedule":{"intervalMinutes":15}}"#).unwrap();
        assert!(default_network.schedule.unwrap().requires_network);

        for json in [
            r#"{"id":"p","schedule":{"intervalMinutes":14}}"#,
            r#"{"id":"p","schedule":{"intervalMinutes":10081}}"#,
            r#"{"id":"p","schedule":[]}"#,
            r#"{"id":"p","schedule":{}}"#,
        ] {
            assert!(PluginManifest::parse(json).is_err(), "{json}");
        }
        assert!(PluginManifest::parse(r#"{"id":"p"}"#).unwrap().schedule.is_none());
    }

    #[test]
    fn 非法_datasets_拒载() {
        assert!(PluginManifest::parse(
            r#"{"id":"p","datasets":[{"key":"bills","schema":1},{"key":"bills","schema":2}]}"#
        )
        .is_err());
        assert!(PluginManifest::parse(r#"{"id":"p","datasets":[{"key":"bills","schema":0}]}"#).is_err());
        assert!(PluginManifest::parse(
            r#"{"id":"p","datasets":[{"key":"bills","schema":1,"maxRecords":0}]}"#
        )
        .is_err());
    }

    #[test]
    fn 数据集配额超过宿主上限会拒载() {
        let above_retention = crate::plugins::dataset::MAX_RETENTION_DAYS + 1;
        let above_records = crate::plugins::dataset::MAX_DATASET_RECORDS + 1;
        let above_record_bytes = crate::plugins::dataset::MAX_DATASET_RECORD_BYTES + 1;
        for manifest in [
            format!(r#"{{"id":"p","datasets":[{{"key":"d","schema":1,"retentionDays":{above_retention}}}]}}"#),
            format!(r#"{{"id":"p","datasets":[{{"key":"d","schema":1,"maxRecords":{above_records}}}]}}"#),
            format!(r#"{{"id":"p","datasets":[{{"key":"d","schema":1,"maxRecordBytes":{above_record_bytes}}}]}}"#),
            r#"{"id":"p","datasets":[{"key":"d","schema":1,"retentionDays":9223372036854775807}]}"#.to_string(),
        ] {
            assert!(PluginManifest::parse(&manifest).is_err(), "{manifest}");
        }
    }

    #[test]
    fn 非法_consumes_拒载() {
        assert!(PluginManifest::parse(
            r#"{"id":"c","consumes":[{"provider":"a:b","key":"bills","schema":1}]}"#
        )
        .is_err());
        assert!(
            PluginManifest::parse(r#"{"id":"c","consumes":[{"provider":"a","key":"bills","schema":0}]}"#)
                .is_err()
        );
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

        // 公网域名命中 httpAllowlist 时放行；未声明仍然拒载
        assert_eq!(
            parsed(r#"{"id":"a","httpAllowlist":["linux.do"],"web":{"external":"https://linux.do"}}"#)
                .unwrap()
                .as_deref(),
            Some("https://linux.do")
        );
        assert!(parsed(r#"{"id":"a","web":{"external":"https://linux.do"}}"#).is_err());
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
        assert!(is_packaged_entry("surface/skin.js"));
        assert!(is_packaged_entry("surface/css/skin.CSS"));
        assert!(!is_packaged_entry("surface/skin.png"));
        assert!(!is_packaged_entry("surface/readme.md"));
        assert!(!is_packaged_entry("README.md"));
        assert!(!is_packaged_entry("main.ts"));
        assert!(!is_packaged_entry("web/run.exe"));
        assert!(!is_packaged_entry("web/noext"));
        assert!(!is_packaged_entry("assets/a.png"));
        for bad in ["", " ", "/abs.js", "\\abs.js", "../x.js", "a/../b.js", "C:x.js"] {
            assert!(!is_safe_entry_name(bad), "{bad:?} 不应通过");
        }
    }

    #[test]
    fn 皮肤声明校验路径与摘要() {
        let parsed = |json: &str| PluginManifest::parse(json).map(|m| m.skin);
        // 至少一项；script/style 分别限定扩展名
        assert!(parsed(r#"{"id":"a","surface":{"skin":{}}}"#).is_err());
        assert!(parsed(r#"{"id":"a","surface":{"skin":{"script":"surface/a.css"}}}"#).is_err());
        assert!(parsed(r#"{"id":"a","surface":{"skin":{"style":"surface/a.js"}}}"#).is_err());
        // 必须位于 surface/ 下，不能绝对/穿越
        assert!(parsed(r#"{"id":"a","surface":{"skin":{"script":"main.js"}}}"#).is_err());
        assert!(parsed(r#"{"id":"a","surface":{"skin":{"script":"/surface/a.js"}}}"#).is_err());
        assert!(parsed(r#"{"id":"a","surface":{"skin":{"script":"surface/../a.js"}}}"#).is_err());
        // surface 不是对象：明确拒载
        assert!(parsed(r#"{"id":"a","surface":[]}"#).is_err());

        let skin = parsed(
            r#"{"id":"a","surface":{"skin":{"script":"surface/skin.js","style":"surface/skin.css"}}}"#,
        )
        .unwrap()
        .expect("应解析出皮肤");
        assert_eq!(skin.script.as_deref(), Some("surface/skin.js"));
        assert_eq!(skin.style.as_deref(), Some("surface/skin.css"));
        assert_eq!(
            skin.digest,
            skin_declaration_digest(Some("surface/skin.js"), Some("surface/skin.css"))
        );
        // 仅声明路径变化也必须改变摘要（授权可据此失效）
        assert_ne!(
            skin.digest,
            skin_declaration_digest(Some("surface/other.js"), Some("surface/skin.css"))
        );
        // 入口不能指向 surface/
        assert!(parsed(r#"{"id":"a","entry":"surface/skin.js"}"#).is_err());
    }

    #[test]
    fn 读包校验皮肤资源存在与大小() {
        let manifest = r#"{"id":"demo","surface":{"skin":{"script":"surface/skin.js"}}}"#;
        let dir = temp_dir("skin-missing");
        std::fs::write(dir.join("manifest.json"), manifest).unwrap();
        assert!(load_dir(&dir).unwrap_err().contains("皮肤资源缺失"));

        std::fs::create_dir_all(dir.join("surface")).unwrap();
        std::fs::write(dir.join("surface/skin.js"), b"console.log(1)").unwrap();
        let package = load_dir(&dir).unwrap();
        assert_eq!(package.manifest.skin.as_ref().unwrap().script.as_deref(), Some("surface/skin.js"));
        // 皮肤不进入 QuickJS 模块图
        assert!(package.modules.iter().all(|(name, _)| name != "surface/skin.js"));
        // 但字节计入内容摘要（与“没有任何皮肤文件”的摘要不同）
        let empty = BTreeMap::new();
        assert_ne!(package.content_hash, content_hash(&empty));

        std::fs::write(dir.join("surface/skin.js"), vec![b'x'; MAX_SKIN_BYTES + 1]).unwrap();
        assert!(load_dir(&dir).unwrap_err().contains("上限"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn logo_必须是_web_下的图片且大小受限() {
        let manifest = |logo: &str| format!("{{\"id\":\"demo\",\"logo\":\"{logo}\"}}");
        assert_eq!(
            PluginManifest::parse(&manifest("web/logo.png"))
                .unwrap()
                .logo
                .as_deref(),
            Some("web/logo.png")
        );
        let err = PluginManifest::parse(&manifest("assets/logo.png")).unwrap_err();
        assert!(err.contains("web/"), "应拒绝 web/ 之外的路径：{err}");
        let err = PluginManifest::parse(&manifest("web/logo.exe")).unwrap_err();
        assert!(err.contains("svg/png"), "应拒绝不支持的扩展名：{err}");

        // 目录模式：合法图片编码成 data URI；超限只忽略图标
        let dir = temp_dir("logo");
        std::fs::write(dir.join("manifest.json"), manifest("web/logo.png")).unwrap();
        std::fs::create_dir_all(dir.join("web")).unwrap();
        std::fs::write(dir.join("web/logo.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        let package = load_dir(&dir).unwrap();
        assert!(package
            .logo_data_uri
            .as_deref()
            .unwrap()
            .starts_with("data:image/png;base64,"));

        std::fs::write(dir.join("web/logo.png"), vec![0u8; MAX_LOGO_BYTES + 1]).unwrap();
        assert!(load_dir(&dir).unwrap().logo_data_uri.is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn zip_正常包可加载() {
        // 重复条目由 `load_zip` 的 `files.insert(...).is_some()` 分支拒绝；
        // zip crate 写入器不允许构造重复项，这里只验证正常路径。
        use std::io::Write;
        let dir = temp_dir("skin-dup");
        let path = dir.join("demo.jsplugin");
        let mut writer = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let options = zip::write::SimpleFileOptions::default();
        writer.start_file("main.js", options).unwrap();
        writer.write_all(b"export {}").unwrap();
        writer.start_file("manifest.json", options).unwrap();
        writer.write_all(br#"{"id":"demo"}"#).unwrap();
        writer.finish().unwrap();
        let package = load_zip(&path).unwrap();
        assert!(package.modules.iter().any(|(name, _)| name == "main.js"));
        let _ = std::fs::remove_dir_all(dir);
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
