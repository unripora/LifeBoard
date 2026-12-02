//! 插件同步与登录（Phase 5.15 拆分）。
//!
//! 从 `plugin.rs` 拆出：这两件事只依赖 `PluginInvoker` 与「显示名」，
//! 与安装/信任/详情是不同的职责。失败一律折成 `ok=false` 或带 `state` 的结果，
//! 前端只负责渲染。

use crate::platform::plugin::{CollectOutcome, LoginField, LoginResult, PluginInvoker};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// `plugin.sync`：只有真正的失败才 `ok=false`。
pub fn sync(invoker: Option<&dyn PluginInvoker>, plugin_id: &str) -> Value {
    let Some(invoker) = invoker else {
        return json!({ "ok": false, "message": "插件能力未装配" });
    };
    match invoker.collect_now(plugin_id) {
        CollectOutcome::Success { written } => {
            json!({ "ok": true, "message": format!("同步完成，写入 {written} 项") })
        }
        CollectOutcome::NoData => {
            json!({ "ok": true, "message": "同步完成，这次没有拿到数据" })
        }
        CollectOutcome::NotLoggedIn => json!({ "ok": false, "message": "请先登录后再同步" }),
        CollectOutcome::Failed { reason } => json!({ "ok": false, "message": reason }),
    }
}

/// `plugin.auth`：多轮登录状态机的一次调用。
pub fn auth(
    invoker: Option<&dyn PluginInvoker>,
    plugin_id: &str,
    display_name: &str,
    intent: &str,
    values: &BTreeMap<String, String>,
) -> Value {
    let Some(invoker) = invoker else {
        return login_json(
            plugin_id,
            plugin_id,
            "FAILED",
            "",
            Vec::new(),
            None,
            Some("插件能力未装配"),
            false,
            None,
        );
    };

    if intent == "LOGOUT" {
        invoker.logout(plugin_id);
        return login_json(
            plugin_id,
            display_name,
            "CLOSED",
            "",
            Vec::new(),
            None,
            None,
            false,
            Some(&format!("已退出 {display_name}")),
        );
    }

    // 核心向 PluginInvoker 传大写意图（OPEN/SUBMIT/RESTART/ABANDON），
    // 转成插件侧小写契约由各宿主的 invoker 负责（Android 的 intentToLogin 依赖大写）。
    match invoker.login(plugin_id, intent, values) {
        LoginResult::NeedInput {
            prompt,
            fields,
            captcha_image,
        } => {
            // 表单里没有账号字段 = 已过第一轮，必须留一条回账号密码的路
            let can_restart = !fields.iter().any(|field| field.name == "account");
            login_json(
                plugin_id,
                display_name,
                "NEED_INPUT",
                &prompt,
                fields,
                captcha_image,
                None,
                can_restart,
                None,
            )
        }
        LoginResult::Success => login_json(
            plugin_id,
            display_name,
            "SUCCESS",
            "",
            Vec::new(),
            None,
            None,
            false,
            Some(&format!("{display_name} 登录成功")),
        ),
        LoginResult::Failure { message } => {
            let text = if intent == "ABANDON" {
                format!("{display_name} 放弃登录时出错：{message}")
            } else {
                format!("{display_name} 登录失败：{message}")
            };
            login_json(
                plugin_id,
                display_name,
                "FAILED",
                "",
                Vec::new(),
                None,
                Some(&message),
                false,
                Some(&text),
            )
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn login_json(
    plugin_id: &str,
    display_name: &str,
    state: &str,
    prompt: &str,
    fields: Vec<LoginField>,
    captcha_image: Option<String>,
    error: Option<&str>,
    can_restart: bool,
    message: Option<&str>,
) -> Value {
    json!({
        "pluginId": plugin_id,
        "displayName": display_name,
        "state": state,
        "prompt": prompt,
        "fields": fields.into_iter().map(|field| json!({
            "name": field.name,
            "displayName": field.display_name,
            "secret": field.secret,
            "hint": field.hint,
        })).collect::<Vec<_>>(),
        "captchaImage": captcha_image,
        "error": error,
        "canRestart": can_restart,
        "message": message,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::plugin::{ActionResult, AuthState, PluginHealth};
    use std::sync::Mutex;

    #[derive(Default)]
    struct IntentCapture(Mutex<Vec<String>>);

    impl PluginInvoker for IntentCapture {
        fn health(&self, _: &str) -> Option<PluginHealth> {
            unreachable!()
        }
        fn auth_state(&self, _: &str) -> Option<AuthState> {
            unreachable!()
        }
        fn detail_ui(&self, _: &str) -> Option<Value> {
            unreachable!()
        }
        fn collect_now(&self, _: &str) -> CollectOutcome {
            unreachable!()
        }
        fn login(&self, _: &str, intent: &str, _: &BTreeMap<String, String>) -> LoginResult {
            self.0.lock().unwrap().push(intent.to_string());
            LoginResult::Success
        }
        fn logout(&self, _: &str) {
            unreachable!()
        }
        fn action(&self, _: &str, _: &str, _: Option<&str>) -> ActionResult {
            unreachable!()
        }
        fn submit_session(&self, _: &str, _: &str, _: &str) -> bool {
            unreachable!()
        }
    }

    #[test]
    fn 登录意图原样传给宿主避免Android误判为提交() {
        let invoker = IntentCapture::default();
        for intent in ["OPEN", "SUBMIT", "RESTART", "ABANDON"] {
            let result = auth(Some(&invoker), "test", "测试插件", intent, &BTreeMap::new());
            assert_eq!(result["state"], "SUCCESS");
        }
        assert_eq!(
            *invoker.0.lock().unwrap(),
            vec!["OPEN", "SUBMIT", "RESTART", "ABANDON"],
        );
    }
}
