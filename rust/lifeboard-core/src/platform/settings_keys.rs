//! 已知设置键的类型契约（与 Kotlin `SettingsKeyTypes` 对齐）。
//!
//! `app_setting.valueType` 的合法值：`string` / `int` / `long` / `bool`。
//! 当前宿主真实使用的非字符串键只有四类布尔开关；其余键默认 string。
//! 两端列表必须保持一致，后续由对照测试锁定。

pub const STRING: &str = "string";
pub const INT: &str = "int";
pub const LONG: &str = "long";
pub const BOOL: &str = "bool";

pub const BOOL_KEYS: &[&str] = &[
    "pluginNetworkHttpEnabled",
    "pluginNetworkSurfaceEnabled",
    "plugin.runtime.lazy",
    "plugin.runtime.evict",
];

pub fn type_of(key: &str) -> &'static str {
    if BOOL_KEYS.contains(&key) {
        BOOL
    } else {
        STRING
    }
}

/// 把值按声明类型规范化；无法解析时退化为 string。
pub fn normalize(key: &str, value: &str) -> (String, String) {
    if type_of(key) == BOOL {
        return match value.trim().to_ascii_lowercase().as_str() {
            "true" | "1" => ("true".to_string(), BOOL.to_string()),
            "false" | "0" => ("false".to_string(), BOOL.to_string()),
            _ => (value.to_string(), STRING.to_string()),
        };
    }
    (value.to_string(), STRING.to_string())
}
