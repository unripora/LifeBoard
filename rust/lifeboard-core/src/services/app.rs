//! 平台查询类方法（Phase 5.13）。
//!
//! 图标、原生能力自检与「去授权」跳转都依赖宿主注入的平台实现。
//! Rust Core 尚未装配这些能力，按 Kotlin 未装配分支返回安全默认：
//! 图标 `null`、能力 `available=false`、跳转 `false`——界面据此显示
//! 「当前平台没有」，而不是把几项能力全标成「未开启」让用户白找设置。
//! `app.info` 走 [`AppInfo`] 值对象：壳侧注入真实包名与版本，未注入时给核心默认值。

use serde_json::{json, Value};

/// 关于页展示的运行环境信息，字段与 Kotlin `AppInfoDto` 一一对应。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppInfo {
    pub package_id: String,
    pub version_name: String,
    pub app_label: String,
    pub build_number: i64,
    pub os_description: String,
    pub device_description: String,
    pub min_platform: String,
    pub target_platform: String,
    pub updated_at: String,
}

impl Default for AppInfo {
    /// 核心默认值只描述「Rust 核心」，不伪造宿主包名与构建号。
    fn default() -> Self {
        Self {
            package_id: "com.lifeboard.core".to_string(),
            version_name: crate::CORE_VERSION.to_string(),
            app_label: "LifeBoard".to_string(),
            build_number: 0,
            os_description: std::env::consts::OS.to_string(),
            device_description: std::env::consts::ARCH.to_string(),
            min_platform: String::new(),
            target_platform: String::new(),
            updated_at: String::new(),
        }
    }
}

impl AppInfo {
    pub fn to_json(&self) -> Value {
        json!({
            "packageId": self.package_id,
            "versionName": self.version_name,
            "appLabel": self.app_label,
            "buildNumber": self.build_number,
            "osDescription": self.os_description,
            "deviceDescription": self.device_description,
            "minPlatform": self.min_platform,
            "targetPlatform": self.target_platform,
            "updatedAt": self.updated_at,
        })
    }
}

/// `app.icon`：未装配图标提供方时返回 `{dataUri:null}`。
pub fn icon() -> Value {
    json!({ "dataUri": Value::Null })
}

/// `app.native.status`：未装配原生能力后端时 `available=false`。
pub fn native_status() -> Value {
    json!({ "available": false, "items": [] })
}

/// `app.native.open`：未装配或不认识该键都返回 `false`。
pub fn native_open(_key: &str) -> bool {
    false
}

/// `panel.sourceHealth.open`：未装配数据源探测器时返回 `false`。
pub fn source_health_open(_action_key: &str) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 关于信息默认值来自核心常量() {
        let info = AppInfo::default();
        let value = info.to_json();
        assert_eq!(value["packageId"], "com.lifeboard.core");
        assert_eq!(value["versionName"], crate::CORE_VERSION);
        assert_eq!(value["appLabel"], "LifeBoard");
        assert_eq!(value["buildNumber"], 0);
        assert!(!value["osDescription"].as_str().unwrap().is_empty());
    }

    #[test]
    fn 平台查询未装配时返回安全默认() {
        assert_eq!(icon(), json!({ "dataUri": Value::Null }));
        let status = native_status();
        assert_eq!(status["available"], false);
        assert!(status["items"].as_array().unwrap().is_empty());
        assert!(!native_open("notification"));
        assert!(!source_health_open("usage"));
    }
}
