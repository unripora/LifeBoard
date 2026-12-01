//! 提醒自检页（Phase 5.12）。
//!
//! 与 Kotlin `RemindService` 的未装配分支一致：没有平台提醒后端时，
//! 状态返回空权限与空任务，测试动作返回「当前平台没有提醒能力」。
//! 建测试任务、立即触发、清理都依赖系统闹钟与通知，属 Phase 6 平台装配范围。

use serde_json::{json, Value};

/// `remind.status`。
pub fn status() -> Value {
    json!({ "permissions": [], "tasks": [] })
}

/// `remind.test`：后端未装配时任何动作都返回同一条提示。
pub fn test() -> Value {
    json!({ "ok": false, "message": "当前平台没有提醒能力" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 未装配时状态为空且测试明确失败() {
        let status = status();
        assert!(status["permissions"].as_array().unwrap().is_empty());
        assert!(status["tasks"].as_array().unwrap().is_empty());

        let result = test();
        assert_eq!(result["ok"], false);
        assert_eq!(result["message"], "当前平台没有提醒能力");
    }
}
