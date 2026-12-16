//! LifeBoard Rust Core（Phase 3 起）。
//!
//! 目标形态：桌面（Tauri 同进程）、Android（`.so` + UniFFI）与后续无头形态共用的
//! 唯一业务核心。当前阶段只建立骨架与最重要的地基——数据库与桥信封，
//! 业务服务按 Phase 5 逐域迁入。
//!
//! 模块边界按职责划分，避免后续再拆：
//! - [`db`]：SQLite 打开、版本迁移、单写者约束；
//! - [`bridge`]：方法名 → 处理器，统一 `{ok,result|error}` 信封；
//! - [`platform`]：密钥、通知、文件、调度等平台能力 trait；
//! - [`plugins`] / [`proxy`] / [`scheduler`]：Phase 4 起填充。

#[cfg(target_os = "android")]
mod android;
pub mod bridge;
pub mod db;
pub mod ffi;
pub mod platform;
pub mod plugins;
pub mod proxy;
pub mod scheduler;
pub mod services;

/// 核心版本；宿主用它判断能力/协议是否匹配。
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

// UniFFI scaffolding 必须生成在 crate 根：宏展开会引用 `crate::UniFfiTag`
uniffi::setup_scaffolding!();
