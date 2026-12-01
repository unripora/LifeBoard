//! 代理端口的数据形状与后端契约（对齐 Kotlin `PluginProxyDtos` / `ProxyFetchBackend`）。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const DEFAULT_HOST: &str = "127.0.0.1";
pub const REMOTE_HOST: &str = "0.0.0.0";

/// 持久化配置；与 Kotlin 同名字段一一对应。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfig {
    pub enabled: bool,
    pub host: String,
    /// 0 表示随机分配
    pub port: u16,
    /// 绑定 0.0.0.0 的二次确认标记；切回本机即重置
    pub remote_confirmed: bool,
    /// 仅对 0.0.0.0 生效的来源 IP 白名单
    pub ip_allowlist: Vec<String>,
}

impl Default for ProxyConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            host: DEFAULT_HOST.to_string(),
            port: 0,
            remote_confirmed: false,
            ip_allowlist: Vec::new(),
        }
    }
}

/// `plugin.proxy.configure` 的入参。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfigureRequest {
    pub enabled: bool,
    pub host: Option<String>,
    pub port: Option<i32>,
    pub ip_allowlist: Option<Vec<String>>,
    #[serde(default)]
    pub remote_confirmed: bool,
}

/// 状态快照，字段与 Kotlin DTO 一致（前端直接消费）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyStatus {
    pub available: bool,
    pub enabled: bool,
    pub running: bool,
    pub host: String,
    pub port: u16,
    pub actual_port: u16,
    pub base_url: Option<String>,
    pub remote: bool,
    pub remote_confirmed: bool,
    pub requires_confirmation: bool,
    pub ip_allowlist: Vec<String>,
    pub message: Option<String>,
}

/// 一条出站审计。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyAuditEntry {
    pub time: i64,
    pub plugin_id: String,
    pub method: String,
    pub url: String,
    pub status: u16,
    pub ok: bool,
    pub error: Option<String>,
}

/// 代理转发请求（由后端真正发出）。
#[derive(Debug, Clone)]
pub struct FetchRequest {
    pub url: String,
    pub method: String,
    pub headers: BTreeMap<String, String>,
    pub body: Option<String>,
    pub timeout_ms: Option<u64>,
    /// 核心已据此校验首个 URL 的生效白名单（覆盖值优先）；
    /// 后端跟随重定向时必须对每一跳用同一份名单重新校验
    pub allowlist: Vec<String>,
}

/// 转发结果；`ok` 表示网络层成功，HTTP 状态属于业务信息。
#[derive(Debug, Clone)]
pub struct FetchResult {
    pub ok: bool,
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: String,
    pub body_base64: Option<String>,
    pub error: Option<String>,
}

/// 代理真正依赖的网络能力。
///
/// 生产实现随 Phase 5 的 HTTP 客户端接入；测试用假后端即可验证端口、
/// 令牌、白名单与审计行为，不必起真实网络。
pub trait ProxyBackend: Send + Sync {
    /// manifest 声明的白名单；`None` 表示插件未安装或不可读
    fn manifest_allowlist(&self, plugin_id: &str) -> Option<Vec<String>>;

    /// 生效白名单：覆盖值优先，其次 manifest
    fn effective_allowlist(&self, plugin_id: &str) -> Option<Vec<String>>;

    fn fetch(&self, plugin_id: &str, request: FetchRequest) -> FetchResult;
}
