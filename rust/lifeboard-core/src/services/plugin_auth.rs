//! 插件同步与登录（Phase 5.15 拆分）。
//!
//! 从 `plugin.rs` 拆出：这两件事只依赖 `PluginInvoker` 与「显示名」，
//! 与安装/信任/详情是不同的职责。失败一律折成 `ok=false` 或带 `state` 的结果，
//! 前端只负责渲染。

use crate::platform::plugin::{
    AuthState, CollectOutcome, LoginField, LoginResult, PluginInvoker, PluginScope,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// `plugin.sync`：只有真正的失败才 `ok=false`。
pub fn sync(invoker: Option<&dyn PluginInvoker>, scope: &PluginScope) -> Value {
    let Some(invoker) = invoker else {
        return json!({ "ok": false, "message": "插件能力未装配" });
    };
    match invoker.collect_now(scope) {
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
    scope: &PluginScope,
    display_name: &str,
    intent: &str,
    values: &BTreeMap<String, String>,
) -> Value {
    let plugin_id = scope.plugin_id.as_str();
    let instance_id = scope.instance_id.as_str();
    let Some(invoker) = invoker else {
        return login_json(
            plugin_id,
            instance_id,
            plugin_id,
            "FAILED",
            "",
            Vec::new(),
            None,
            Some("插件能力未装配"),
            false,
            None,
            None,
        );
    };

    if intent == "LOGOUT" {
        invoker.logout(scope);
        return login_json(
            plugin_id,
            instance_id,
            display_name,
            "CLOSED",
            "",
            Vec::new(),
            None,
            None,
            false,
            Some(&format!("已退出 {display_name}")),
            None,
        );
    }

    // 核心向 PluginInvoker 传大写意图（OPEN/SUBMIT/RESTART/ABANDON），
    // 转成插件侧小写契约由各宿主的 invoker 负责（Android 的 intentToLogin 依赖大写）。
    match invoker.login(scope, intent, values) {
        LoginResult::NeedInput {
            prompt,
            fields,
            captcha_image,
        } => {
            // 表单里没有账号字段 = 已过第一轮，必须留一条回账号密码的路
            let can_restart = !fields.iter().any(|field| field.name == "account");
            login_json(
                plugin_id,
                instance_id,
                display_name,
                "NEED_INPUT",
                &prompt,
                fields,
                captcha_image,
                None,
                can_restart,
                None,
                None,
            )
        }
        LoginResult::Success => {
            // 登录成功后拿账号名回填实例名；取不到就留空，由用户自己改。
            let account_name = invoker.auth_state(scope).and_then(|state| match state {
                AuthState::LoggedIn { account_name } => account_name,
                _ => None,
            });
            login_json(
                plugin_id,
                instance_id,
                display_name,
                "SUCCESS",
                "",
                Vec::new(),
                None,
                None,
                false,
                Some(&format!("{display_name} 登录成功")),
                account_name.as_deref(),
            )
        }
        LoginResult::Failure { message } => {
            let text = if intent == "ABANDON" {
                format!("{display_name} 放弃登录时出错：{message}")
            } else {
                format!("{display_name} 登录失败：{message}")
            };
            login_json(
                plugin_id,
                instance_id,
                display_name,
                "FAILED",
                "",
                Vec::new(),
                None,
                Some(&message),
                false,
                Some(&text),
                None,
            )
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn login_json(
    plugin_id: &str,
    instance_id: &str,
    display_name: &str,
    state: &str,
    prompt: &str,
    fields: Vec<LoginField>,
    captcha_image: Option<String>,
    error: Option<&str>,
    can_restart: bool,
    message: Option<&str>,
    account_name: Option<&str>,
) -> Value {
    json!({
        "pluginId": plugin_id,
        "instanceId": instance_id,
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
        "accountName": account_name,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::plugin::{ActionResult, AuthState, PluginHealth, PluginScope};
    use std::sync::Mutex;

    #[derive(Default)]
    struct IntentCapture(Mutex<Vec<String>>);

    impl PluginInvoker for IntentCapture {
        fn health(&self, _: &PluginScope) -> Option<PluginHealth> {
            unreachable!()
        }
        fn auth_state(&self, _: &PluginScope) -> Option<AuthState> {
            // 登录成功后核心会读一次登录态拿账号名；取不到就留空
            None
        }
        fn detail_ui(&self, _: &PluginScope) -> Option<Value> {
            unreachable!()
        }
        fn collect_now(&self, _: &PluginScope) -> CollectOutcome {
            unreachable!()
        }
        fn login(
            &self,
            _: &PluginScope,
            intent: &str,
            _: &BTreeMap<String, String>,
        ) -> LoginResult {
            self.0.lock().unwrap().push(intent.to_string());
            LoginResult::Success
        }
        fn logout(&self, _: &PluginScope) {
            unreachable!()
        }
        fn action(&self, _: &PluginScope, _: &str, _: Option<&str>) -> ActionResult {
            unreachable!()
        }
        fn submit_session(&self, _: &PluginScope, _: &str, _: &str) -> bool {
            unreachable!()
        }
    }

    #[test]
    fn 登录意图原样传给宿主避免Android误判为提交() {
        let invoker = IntentCapture::default();
        let scope = PluginScope::plugin("test");
        for intent in ["OPEN", "SUBMIT", "RESTART", "ABANDON"] {
            let result = auth(Some(&invoker), &scope, "测试插件", intent, &BTreeMap::new());
            assert_eq!(result["state"], "SUCCESS");
        }
        assert_eq!(
            *invoker.0.lock().unwrap(),
            vec!["OPEN", "SUBMIT", "RESTART", "ABANDON"],
        );
    }
}
