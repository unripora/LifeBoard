//! 插件本地代理端口（Phase 3.3）。
//!
//! 行为对齐 Kotlin `PluginProxyServer` / `PluginProxyStore`：
//! - 默认只绑 `127.0.0.1`，绑 `0.0.0.0` 需要二次确认；
//! - `/fetch` 只认 `X-Plugin-Token`，令牌决定插件身份；
//! - 域名白名单与 `http.fetch` 共用后端同一份判定；
//! - 出站请求全部进审计（最近 500 条，新的在前）。
//!
//! 网络实现通过 [`types::ProxyBackend`] 注入，端口/令牌/白名单/审计可独立测试。

pub mod policy;
mod server;
mod store;
pub mod types;

pub use policy::normalize_allowlist_entry;
pub use server::{AllowlistInfo, ProxyService};
pub use store::ProxyStore;
pub use types::{
    FetchRequest, FetchResult, ProxyAuditEntry, ProxyBackend, ProxyConfig, ProxyConfigureRequest,
    ProxyStatus, DEFAULT_HOST, REMOTE_HOST,
};
