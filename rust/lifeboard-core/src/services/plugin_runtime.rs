//! 插件运行时能力（Phase 5.15）。
//!
//! 对应 Kotlin `PluginRuntimeService`：网页入口、受控网络、动作、会话输入与卡片树。
//! 所有失败折成 `{ok:false}` / `available:false`，前端只需要一句可展示的话；
//! 未装配后端时按 Kotlin 分支给出同样的安全默认，不抛异常。

use crate::platform::plugin::{
    ActionResult, PagePurpose, PluginScope, PluginWeb, PluginWebPage, PluginWebRequest,
    PluginWebResult, PluginWidgets,
};
use crate::services::plugin_page;
use serde_json::{json, Value};

/// `purpose:'surface'` 的运行时解析预算：覆盖冷启动、排队、同步执行与异步等待。
pub const SURFACE_BUDGET_MS: u32 = 2_500;

/// `plugin.web.page`：没有网页入口不是错误，前端回落到节点协议。
///
/// `view` 不调用插件运行时，保持卡片/详情页原有行为；`surface` 才允许插件
/// 在运行时决定地址，并为这次解析登记一份不可变快照（返回 `resolutionId`）。
pub fn web_page(
    web: Option<&dyn PluginWeb>,
    scope: &PluginScope,
    purpose: PagePurpose,
    budget_ms: u32,
) -> Value {
    let Some(web) = web else {
        return unavailable(scope, purpose, "插件网页能力未装配");
    };
    match purpose {
        PagePurpose::View => match web.page(&scope.plugin_id) {
            None => unavailable(scope, purpose, "这个插件没有网页入口"),
            Some(page) => page_value(scope, purpose, page, None, None),
        },
        PagePurpose::Surface => {
            let page = web.page_for(
                &scope.plugin_id,
                &scope.instance_id,
                PagePurpose::Surface,
                budget_ms,
            );
            let Some(page) = page else {
                return unavailable(scope, purpose, "这个插件没有网页入口");
            };
            let Some(raw) = page.external.as_deref() else {
                // 没有运行时地址：退回包内静态页面。
                return page_value(scope, purpose, page, None, None);
            };
            let Some(target) = plugin_page::validate_surface_url(raw) else {
                // 非法钩子结果按无返回值回退：再按 view 优先级找一次安全页面。
                return match web.page(&scope.plugin_id) {
                    None => unavailable(scope, purpose, "插件返回的页面地址不可用"),
                    Some(fallback) => {
                        page_value(scope, purpose, fallback, None, Some("插件返回的页面地址不可用"))
                    }
                };
            };
            let resolution_id = plugin_page::register(
                &scope.plugin_id,
                &scope.instance_id,
                &target,
                page.package_fingerprint.as_deref(),
                page.skin_declaration_digest.as_deref(),
            );
            page_value(scope, purpose, page, Some((&target, resolution_id)), None)
        }
    }
}

fn unavailable(scope: &PluginScope, purpose: PagePurpose, message: &str) -> Value {
    json!({
        "available": false,
        "entry": Value::Null,
        "html": Value::Null,
        "external": Value::Null,
        "message": message,
        "purpose": purpose.as_str(),
        "instanceId": scope.instance_id,
        "resolutionId": Value::Null,
        "origin": Value::Null,
        "skin": Value::Null,
    })
}

fn page_value(
    scope: &PluginScope,
    purpose: PagePurpose,
    page: PluginWebPage,
    resolution: Option<(&plugin_page::PageTarget, String)>,
    warning: Option<&str>,
) -> Value {
    let (external, resolution_id, origin) = match resolution {
        Some((target, id)) => (Some(target.url.clone()), Some(id), Some(target.origin.clone())),
        None => (page.external, None, None),
    };
    let skin = page.skin_declaration_digest.map(|digest| {
        json!({ "declarationDigest": digest })
    });
    json!({
        "available": true,
        "entry": page.entry,
        "html": page.html,
        "external": external,
        "message": warning,
        "purpose": purpose.as_str(),
        "instanceId": scope.instance_id,
        "resolutionId": resolution_id,
        "origin": origin,
        "skin": skin,
    })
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
        let page = web_page(None, &scope, PagePurpose::View, SURFACE_BUDGET_MS);
        assert_eq!(page["available"], false);
        assert_eq!(page["message"], "插件网页能力未装配");
        assert_eq!(page["purpose"], "view");
        assert_eq!(page["resolutionId"], Value::Null);

        let surface = web_page(None, &scope, PagePurpose::Surface, SURFACE_BUDGET_MS);
        assert_eq!(surface["available"], false);
        assert_eq!(surface["purpose"], "surface");

        let fetched = http_fetch(None, &scope, &request());
        assert_eq!(fetched["ok"], false);
        assert_eq!(fetched["status"], 0);
        assert_eq!(fetched["error"], "插件网页能力未装配");
    }

    struct FakeWeb {
        surface: Option<String>,
    }

    impl crate::platform::plugin::PluginWeb for FakeWeb {
        fn page(&self, _plugin_id: &str) -> Option<crate::platform::plugin::PluginWebPage> {
            Some(crate::platform::plugin::PluginWebPage {
                entry: "web/index.html".to_string(),
                html: String::new(),
                external: None,
                package_fingerprint: Some("pkg".to_string()),
                skin_declaration_digest: None,
            })
        }

        fn page_for(
            &self,
            _plugin_id: &str,
            _instance_id: &str,
            purpose: PagePurpose,
            _budget_ms: u32,
        ) -> Option<crate::platform::plugin::PluginWebPage> {
            if purpose != PagePurpose::Surface {
                return self.page(_plugin_id);
            }
            Some(crate::platform::plugin::PluginWebPage {
                entry: String::new(),
                html: String::new(),
                external: self.surface.clone(),
                package_fingerprint: Some("pkg".to_string()),
                skin_declaration_digest: None,
            })
        }

        fn fetch(
            &self,
            _scope: &PluginScope,
            _request: &PluginWebRequest,
        ) -> PluginWebResult {
            PluginWebResult {
                ok: false,
                status: 0,
                headers: Default::default(),
                body: String::new(),
                body_base64: None,
                error: Some("unused".to_string()),
            }
        }
    }

    #[test]
    fn surface_合法地址登记快照并返回解析id() {
        let web = FakeWeb {
            surface: Some("http://127.0.0.1:3000".to_string()),
        };
        let scope = PluginScope::new("com.demo", "inst_1");
        let page = web_page(Some(&web), &scope, PagePurpose::Surface, SURFACE_BUDGET_MS);
        assert_eq!(page["available"], true);
        assert_eq!(page["purpose"], "surface");
        assert_eq!(page["instanceId"], "inst_1");
        assert_eq!(page["external"], "http://127.0.0.1:3000/");
        assert_eq!(page["origin"], "http://127.0.0.1:3000");
        let id = page["resolutionId"].as_str().expect("应返回 resolutionId");
        let snapshot = plugin_page::get(id).expect("快照应存在");
        assert_eq!(snapshot.plugin_id, "com.demo");
        assert_eq!(snapshot.instance_id, "inst_1");
        assert_eq!(snapshot.origin, "http://127.0.0.1:3000");
    }

    #[test]
    fn surface_非法地址回退到view页面() {
        let web = FakeWeb {
            surface: Some("https://example.com".to_string()),
        };
        let scope = PluginScope::new("com.demo", "inst_1");
        let page = web_page(Some(&web), &scope, PagePurpose::Surface, SURFACE_BUDGET_MS);
        assert_eq!(page["available"], true);
        assert_eq!(page["entry"], "web/index.html");
        assert_eq!(page["external"], Value::Null);
        assert_eq!(page["resolutionId"], Value::Null);
        assert!(page["message"].as_str().unwrap_or("").contains("不可用"));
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
