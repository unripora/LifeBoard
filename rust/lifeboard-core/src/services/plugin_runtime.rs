//! 插件运行时能力（Phase 5.15）。
//!
//! 对应 Kotlin `PluginRuntimeService`：网页入口、受控网络、动作、会话输入与卡片树。
//! 所有失败折成 `{ok:false}` / `available:false`，前端只需要一句可展示的话；
//! 未装配后端时按 Kotlin 分支给出同样的安全默认，不抛异常。

use crate::platform::plugin::{
    ActionResult, PluginScope, PluginWeb, PluginWebRequest, PluginWebResult, PluginWidgets,
};
use serde_json::{json, Value};

/// `plugin.web.page`：没有网页入口不是错误，前端回落到节点协议。
pub fn web_page(web: Option<&dyn PluginWeb>, plugin_id: &str) -> Value {
    let Some(web) = web else {
        return json!({
            "available": false,
            "entry": Value::Null,
            "html": Value::Null,
            "external": Value::Null,
            "message": "插件网页能力未装配",
        });
    };
    match web.page(plugin_id) {
        None => json!({
            "available": false,
            "entry": Value::Null,
            "html": Value::Null,
            "external": Value::Null,
            "message": "这个插件没有网页入口",
        }),
        Some(page) => json!({
            "available": true,
            "entry": page.entry,
            "html": page.html,
            "external": page.external,
            "message": Value::Null,
        }),
    }
}

/// `http.fetch`：非 2xx 仍是 `ok=true`，只有网络层失败才 `ok=false`。
pub fn http_fetch(
    web: Option<&dyn PluginWeb>,
    scope: &PluginScope,
    request: &PluginWebRequest,
) -> Value {
    let Some(web) = web else {
        return fetch_json(PluginWebResult {
            ok: false,
            status: 0,
            headers: Default::default(),
            body: String::new(),
            body_base64: None,
            error: Some("插件网页能力未装配".to_string()),
        });
    };
    fetch_json(web.fetch(scope, request))
}

fn fetch_json(result: PluginWebResult) -> Value {
    json!({
        "ok": result.ok,
        "status": result.status,
        "headers": result.headers,
        "body": result.body,
        "bodyBase64": result.body_base64,
        "error": result.error,
    })
}

/// `plugin.action`：动作失败折成 `{ok:false}`，不抛异常。
pub fn action(
    widgets: Option<&dyn PluginWidgets>,
    scope: &PluginScope,
    action_id: &str,
    value: Option<&str>,
) -> Value {
    let Some(widgets) = widgets else {
        return json!({ "ok": false, "message": "插件能力未装配" });
    };
    action_json(widgets.action(scope, action_id, value))
}

fn action_json(result: ActionResult) -> Value {
    match result {
        ActionResult::Done => json!({ "ok": true, "message": Value::Null }),
        ActionResult::ShowMessage(message) => json!({ "ok": true, "message": message }),
    }
}

/// `plugin.session.submit`：未连接或源不支持写入时返回 `false`，提示而不是静默丢消息。
pub fn session_submit(
    widgets: Option<&dyn PluginWidgets>,
    scope: &PluginScope,
    key: &str,
    text: &str,
) -> Value {
    let Some(widgets) = widgets else {
        return json!({ "ok": false, "message": "插件能力未装配" });
    };
    if widgets.submit_session(scope, key, text) {
        json!({ "ok": true, "message": Value::Null })
    } else {
        json!({ "ok": false, "message": "会话未连接或暂不支持发送" })
    }
}

/// `panel.widget.list`：未装配时为空，弹窗据此显示「没有可用卡片」。
pub fn widget_list(widgets: Option<&dyn PluginWidgets>) -> Value {
    let Some(widgets) = widgets else {
        return json!([]);
    };
    Value::Array(
        widgets
            .list_widgets()
            .into_iter()
            .map(|entry| {
                json!({
                    "pluginId": entry.plugin_id,
                    "instanceId": entry.instance_id,
                    "instanceLabel": entry.instance_label,
                    "pluginName": entry.plugin_name,
                    "widgetId": entry.widget_id,
                    "title": entry.title,
                    "size": entry.size,
                })
            })
            .collect(),
    )
}

/// `panel.widget.tree`：统一包一层 `{root}`。
///
/// `root` 为 `null` 表示插件缺失或已移除该卡片，与 Kotlin 桥契约一致，
/// 前端据此显示降级文案，而不是把 null 当成请求失败。
pub fn widget_tree(
    widgets: Option<&dyn PluginWidgets>,
    scope: &PluginScope,
    widget_id: &str,
) -> Value {
    let root = widgets
        .and_then(|widgets| widgets.tree(scope, widget_id))
        .map(crate::services::plugin_node::normalize)
        .unwrap_or(Value::Null);
    json!({ "root": root })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn request() -> PluginWebRequest {
        PluginWebRequest {
            url: "https://example.com".to_string(),
            method: "GET".to_string(),
            headers: BTreeMap::new(),
            body: None,
            timeout_ms: None,
        }
    }

    #[test]
    fn 未装配网页后端时降级而不报错() {
        let scope = PluginScope::plugin("com.demo");
        let page = web_page(None, "com.demo");
        assert_eq!(page["available"], false);
        assert_eq!(page["message"], "插件网页能力未装配");

        let fetched = http_fetch(None, &scope, &request());
        assert_eq!(fetched["ok"], false);
        assert_eq!(fetched["status"], 0);
        assert_eq!(fetched["error"], "插件网页能力未装配");
    }

    #[test]
    fn 未装配卡片后端时列表为空动作失败() {
        let scope = PluginScope::plugin("com.demo");
        assert_eq!(widget_list(None), json!([]));
        assert_eq!(
            widget_tree(None, &scope, "w1"),
            json!({ "root": Value::Null })
        );

        let action = action(None, &scope, "refresh", None);
        assert_eq!(action["ok"], false);
        assert_eq!(action["message"], "插件能力未装配");

        let submitted = session_submit(None, &scope, "chat", "你好");
        assert_eq!(submitted["ok"], false);
        assert_eq!(submitted["message"], "插件能力未装配");
    }
}
