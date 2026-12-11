//! 多设备同步：快照导出、三方合并与落地。
//!
//! ## 边界
//!
//! 这一层**不联网**：网络由宿主实现 `SyncTransport` 后注入（见 P_plan M2/M3）。
//! 这里只负责「把本地状态导出成可比较的结构」「合并多份快照」「把结果写回本地」。
//!
//! ## 为什么用 JSON 行而不是强类型结构体
//!
//! 同步要覆盖 9 张表、上百个列。为每张表再定义一套与 `.sq` 同步的结构体，
//! 等于把 schema 维护两份，加一列就要改三处。这里直接用 `serde_json::Map` 承载一行，
//! 列名就是 SQL 列名，加列不需要改同步代码。

pub mod backup;
pub mod codec;
pub(crate) mod deletion;
pub mod merge;
pub mod packages;
pub mod runner;
pub mod scopes;
pub mod snapshot;
mod raw_records;
mod dataset_mirrors;
mod workflow_refs;
mod source_keys;
mod streaks;
pub mod transport;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod regression_tests;
#[cfg(test)]
mod boundary_tests;
#[cfg(test)]
mod scope_tests;
#[cfg(test)]
mod dataset_mirror_tests;
#[cfg(test)]
mod streak_tests;

pub use backup::{
    backup_now, export_local, import_local, list_backups, restore_backup, BackupInfo,
    RestoreOutcome, MAX_BACKUPS,
};
pub use merge::{merge_snapshots, MergeStats};
pub use packages::{
    choose_downloads, decode_index, encode_index, local_keys, merge_indexes, PackageEntry,
    PackageIndex, MAX_PACKAGE_BYTES,
};
pub use runner::{run_sync, SyncOutcome};
pub use scopes::SyncScopes;
pub use snapshot::{
    apply_settings, apply_snapshot, decode_snapshot, encode_snapshot, export_snapshot,
    replace_snapshot, ApplyStats, SyncSnapshot, SyncTables, FORMAT_VERSION,
};
pub use transport::{join_url, RemoteObject, SyncTransport, TransportError, CREATE_ONLY};

use std::fmt;

/// 同步相关错误。桥层只暴露 `code` + `message`，不泄露内部路径。
#[derive(Debug)]
pub enum SyncError {
    /// 快照格式版本不认识（未来版本或损坏）。
    UnsupportedFormat(i64),
    /// 远端 schema 比本地新：必须升级应用，不能猜测兼容。
    SchemaTooNew { local: i64, remote: i64 },
    /// 远端 schema 比本地旧：先升级对端再同步，避免缺列写入失败。
    SchemaTooOld { local: i64, remote: i64 },
    /// 数据库读写失败。
    Db(String),
    /// 快照编解码失败。
    Codec(String),
    /// 行缺少用于匹配的键（uid / 主键）。
    MissingKey(&'static str),
    /// 指定的备份不存在（可能已被滚动清理）。
    BackupNotFound,
    /// 传输层失败（网络、认证、条件写）。
    Transport(String),
}

impl SyncError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnsupportedFormat(_) => "SYNC_FORMAT_UNSUPPORTED",
            Self::SchemaTooNew { .. } => "SYNC_SCHEMA_TOO_NEW",
            Self::SchemaTooOld { .. } => "SYNC_SCHEMA_TOO_OLD",
            Self::Db(_) => "SYNC_DB_ERROR",
            Self::Codec(_) => "SYNC_CODEC_ERROR",
            Self::MissingKey(_) => "SYNC_MISSING_KEY",
            Self::BackupNotFound => "SYNC_BACKUP_NOT_FOUND",
            Self::Transport(_) => "SYNC_TRANSPORT_ERROR",
        }
    }
}

impl fmt::Display for SyncError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedFormat(version) => {
                write!(f, "快照格式版本 {version} 不支持")
            }
            Self::SchemaTooNew { local, remote } => {
                write!(f, "远端 schema {remote} 高于本地 {local}，请先升级应用")
            }
            Self::SchemaTooOld { local, remote } => {
                write!(f, "远端 schema {remote} 低于本地 {local}，请先升级对端应用")
            }
            Self::Db(message) => write!(f, "数据库操作失败：{message}"),
            Self::Codec(message) => write!(f, "快照编解码失败：{message}"),
            Self::MissingKey(key) => write!(f, "快照行缺少同步键：{key}"),
            Self::BackupNotFound => write!(f, "指定的备份不存在或已被清理"),
            Self::Transport(message) => write!(f, "同步传输失败：{message}"),
        }
    }
}

impl From<TransportError> for SyncError {
    fn from(error: TransportError) -> Self {
        Self::Transport(error.to_string())
    }
}

impl std::error::Error for SyncError {}

impl From<rusqlite::Error> for SyncError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(error.to_string())
    }
}

impl From<serde_json::Error> for SyncError {
    fn from(error: serde_json::Error) -> Self {
        Self::Codec(error.to_string())
    }
}

impl From<std::io::Error> for SyncError {
    fn from(error: std::io::Error) -> Self {
        Self::Codec(error.to_string())
    }
}

/// 参与同步的设置项白名单。
///
/// 只放「跨设备有意义」的用户偏好：外观、自定义 CSS、配色与主题库。
/// 代理、窗口尺寸、Android 专属开关、`plugin_trust.*`（安全边界）都不在内。
const PANEL_GRID_PREFIX: &str = "web.panel.grid.";
const PANEL_GRID_MODE_PREFIX: &str = "web.panel.grid.free.";

pub const SETTINGS_KEYS: &[&str] = &[
    "theme_mode",
    "custom_css",
    "custom_palette",
    "custom_themes",
];
