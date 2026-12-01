//! 宿主回调契约（Phase 6.2）。
//!
//! UniFFI 的「外部实现」只能使用按值类型（`String` 而不是 `&str`），
//! 而核心的 [`crate::platform`] trait 面向 Rust 调用方，用引用更自然。
//! 因此这里单独定义 FFI 侧的契约，再用适配器转成核心 trait：
//! 平台层保持纯净，UniFFI 的类型约束也不会倒灌进业务代码。
//!
//! Kotlin 侧实现这些接口后在构造 [`super::CoreHandle`] 时传入；未传入即
//! 保持核心的降级分支（设置读取为空、文件选择不可用），不 panic。

use crate::platform::plugin::FilePicker;
use crate::platform::{CaptureBackend, CollectionBackend, RefreshInterval, SettingsStore};
use std::sync::Arc;

/// 键值设置，对应 Kotlin `SharedPreferences`。
#[uniffi::export(with_foreign)]
pub trait HostSettings: Send + Sync {
    /// 区分「没设过」与「设过空串」，与核心 [`SettingsStore`] 同语义。
    fn contains(&self, key: String) -> bool;
    fn get(&self, key: String) -> String;
    fn put(&self, key: String, value: String);
}

/// 自动刷新周期，对应 Kotlin `RefreshInterval`。
///
/// 周期用过 [`RefreshInterval::name`] 的枚举名传值（`OFF` / `MIN_30` / ...）；
/// 不认识的名字按「不变更」处理，不静默改成默认值。
#[uniffi::export(with_foreign)]
pub trait HostCollection: Send + Sync {
    fn supports_auto_refresh(&self) -> bool;
    fn current_interval(&self) -> String;
    fn set_interval(&self, interval: String);
}

/// 灭屏暂停读屏，对应 Kotlin 无障碍/UsageStats 采集开关。
#[uniffi::export(with_foreign)]
pub trait HostCapture: Send + Sync {
    fn available(&self) -> bool;
    fn pause_on_screen_off(&self) -> bool;
    fn set_pause_on_screen_off(&self, value: bool);
}

/// 系统文件选择；返回本地路径，取消返回 `null`。
#[uniffi::export(with_foreign)]
pub trait HostFilePicker: Send + Sync {
    fn pick_file(&self) -> Option<String>;
}

/// 把 FFI 设置契约接到核心 trait。
pub(crate) struct SettingsAdapter(pub Arc<dyn HostSettings>);

impl SettingsStore for SettingsAdapter {
    fn contains(&self, key: &str) -> bool {
        self.0.contains(key.to_string())
    }

    fn get(&self, key: &str) -> String {
        self.0.get(key.to_string())
    }

    fn put(&self, key: &str, value: &str) {
        self.0.put(key.to_string(), value.to_string());
    }
}

/// 把 FFI 周期契约接到核心 trait。
pub(crate) struct CollectionAdapter(pub Arc<dyn HostCollection>);

impl CollectionBackend for CollectionAdapter {
    fn supports_auto_refresh(&self) -> bool {
        self.0.supports_auto_refresh()
    }

    fn current_interval(&self) -> RefreshInterval {
        RefreshInterval::from_name(&self.0.current_interval()).unwrap_or(RefreshInterval::Off)
    }

    fn set_interval(&self, interval: RefreshInterval) {
        // 这里只会拿到核心枚举，名字必然合法
        self.0.set_interval(interval.name().to_string());
    }
}

/// 把 FFI 读屏契约接到核心 trait。
pub(crate) struct CaptureAdapter(pub Arc<dyn HostCapture>);

impl CaptureBackend for CaptureAdapter {
    fn available(&self) -> bool {
        self.0.available()
    }

    fn pause_on_screen_off(&self) -> bool {
        self.0.pause_on_screen_off()
    }

    fn set_pause_on_screen_off(&self, value: bool) {
        self.0.set_pause_on_screen_off(value);
    }
}

/// 把 FFI 文件选择契约接到核心 trait。
pub(crate) struct FilePickerAdapter(pub Arc<dyn HostFilePicker>);

impl FilePicker for FilePickerAdapter {
    fn pick_file(&self) -> Option<String> {
        self.0.pick_file()
    }
}
