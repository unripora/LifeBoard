//! 平台能力抽象（Phase 3.5 骨架）。
//!
//! 核心只依赖 trait，不 import 任何 `tauri` / `android` / `notify-rust` 类型；
//! 各端在装配时注入实现，后续替换（例如 Windows DPAPI → macOS Keychain）不影响业务代码。

pub mod plugin;
pub mod settings_keys;

use std::path::Path;

/// 凭据加解密。
///
/// 桌面为 DPAPI / 后续 Keychain，Android 为 Keystore；无安全存储的宿主
/// 必须显式返回错误，不能静默明文落盘。
pub trait SecretCodec: Send + Sync {
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String>;
    fn open(&self, sealed: &[u8]) -> Result<Vec<u8>, String>;
}

/// 系统通知发送。
pub trait Notifier: Send + Sync {
    /// `important=true` 对应强提醒（响铃/更醒目渠道），各端按自己的能力映射。
    fn notify(&self, title: &str, body: &str, important: bool) -> Result<(), String>;
}

/// 文件读写（插件包、导出、日志落盘）。
pub trait FileService: Send + Sync {
    fn read(&self, path: &Path) -> Result<Vec<u8>, String>;
    fn write(&self, path: &Path, data: &[u8]) -> Result<(), String>;
}

/// 定时调度（打卡提醒、自动刷新）。
pub trait Scheduler: Send + Sync {
    /// 在 `at_epoch_ms` 触发一次，`tag` 用于取消与去重。
    fn schedule_at(&self, at_epoch_ms: i64, tag: &str) -> Result<(), String>;
    fn cancel(&self, tag: &str);
}

/// 键值设置（外观、回滚偏好等）。
///
/// 与 Kotlin `SettingsStore` 同语义：`contains` 用于区分「没设过」与「设过空串」，
/// 业务层只读写字符串，整型配置由平台自己管理。
pub trait SettingsStore: Send + Sync {
    fn contains(&self, key: &str) -> bool;
    fn get(&self, key: &str) -> String;
    fn put(&self, key: &str, value: &str);
}

/// 主动数据源自动刷新周期，与 Kotlin `RefreshInterval` 枚举名/标签一致。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefreshInterval {
    Off,
    Min30,
    Hour1,
    Hour6,
    Hour12,
    Daily,
}

impl RefreshInterval {
    pub const ALL: [RefreshInterval; 6] = [
        RefreshInterval::Off,
        RefreshInterval::Min30,
        RefreshInterval::Hour1,
        RefreshInterval::Hour6,
        RefreshInterval::Hour12,
        RefreshInterval::Daily,
    ];

    /// 桥协议里的枚举名（Kotlin `enum.name`）。
    pub fn name(self) -> &'static str {
        match self {
            RefreshInterval::Off => "OFF",
            RefreshInterval::Min30 => "MIN_30",
            RefreshInterval::Hour1 => "HOUR_1",
            RefreshInterval::Hour6 => "HOUR_6",
            RefreshInterval::Hour12 => "HOUR_12",
            RefreshInterval::Daily => "DAILY",
        }
    }

    /// 设置页展示文案，与 Kotlin `RefreshInterval.label` 一致。
    pub fn label(self) -> &'static str {
        match self {
            RefreshInterval::Off => "关闭",
            RefreshInterval::Min30 => "每 30 分钟",
            RefreshInterval::Hour1 => "每小时",
            RefreshInterval::Hour6 => "每 6 小时",
            RefreshInterval::Hour12 => "每 12 小时",
            RefreshInterval::Daily => "每天（约 00:05）",
        }
    }

    /// 未知值返回 `None`：前端传错要能被发现，不静默回退默认。
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|item| item.name() == name)
    }
}

/// 自动刷新后端的平台接口；`set_interval` 需同时完成「存周期 + 按新周期重排」。
pub trait CollectionBackend: Send + Sync {
    fn supports_auto_refresh(&self) -> bool;
    fn current_interval(&self) -> RefreshInterval;
    fn set_interval(&self, interval: RefreshInterval);
}

/// 灭屏暂停读屏的平台接口；无读屏能力的宿主 `available=false`。
pub trait CaptureBackend: Send + Sync {
    fn available(&self) -> bool;
    fn pause_on_screen_off(&self) -> bool;
    fn set_pause_on_screen_off(&self, value: bool);
}
