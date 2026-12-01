//! 桥参数读取（Phase 5）。
//!
//! Kotlin 侧用 `requireString` / `requireInt` 这类扩展抛参数异常；这里给同样的
//! 语义：缺失或类型不符返回 `PARAM_INVALID`，由外壳统一转成错误信封。

use crate::bridge::BridgeError;
use serde_json::Value;

pub fn object<'a>(params: Option<&'a Value>, key: &str) -> Result<&'a Value, BridgeError> {
    params
        .and_then(|value| value.get(key))
        .filter(|value| value.is_object())
        .ok_or_else(|| invalid(format!("缺少参数 {key}（应为对象）")))
}

pub fn string(params: Option<&Value>, key: &str) -> Result<String, BridgeError> {
    params
        .and_then(|value| value.get(key))
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| invalid(format!("缺少参数 {key}（应为字符串）")))
}

pub fn optional_string(params: Option<&Value>, key: &str) -> Option<String> {
    params
        .and_then(|value| value.get(key))
        .and_then(Value::as_str)
        .map(str::to_string)
}

pub fn int(params: Option<&Value>, key: &str) -> Result<i64, BridgeError> {
    params
        .and_then(|value| value.get(key))
        .and_then(Value::as_i64)
        .ok_or_else(|| invalid(format!("缺少参数 {key}（应为整数）")))
}

pub fn boolean(params: Option<&Value>, key: &str) -> Result<bool, BridgeError> {
    params
        .and_then(|value| value.get(key))
        .and_then(Value::as_bool)
        .ok_or_else(|| invalid(format!("缺少参数 {key}（应为布尔值）")))
}

pub fn invalid(message: impl Into<String>) -> BridgeError {
    BridgeError::new("PARAM_INVALID", message)
}
