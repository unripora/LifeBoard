//! 插件卡片（实现核心 `PluginWidgets`）。
//!
//! 卡片清单由插件自查：调用导出的 `widgets()` 得到 `[{id,title,size}]`。
//! 动作与会话提交复用调用器，保证与详情页同一套插件状态。

use super::invoker::DesktopInvoker;
use super::PluginRegistry;
use lifeboard_core::platform::plugin::{
    ActionResult, PluginInvoker, PluginScope, PluginWidgetEntry, PluginWidgets,
};
use serde_json::Value;
use std::sync::Arc;

/// 卡片后端。
pub struct DesktopWidgets {
    registry: Arc<PluginRegistry>,
    invoker: DesktopInvoker,
}

impl DesktopWidgets {
    pub fn new(registry: Arc<PluginRegistry>) -> Self {
        Self {
            invoker: DesktopInvoker::new(registry.clone()),
            registry,
        }
    }

    fn call(&self, scope: &PluginScope, function: &str, args: Value) -> Option<Value> {
        let worker = self.registry.worker_for(scope).ok()?;
        let output = worker.call(function, &args.to_string()).ok()?;
        serde_json::from_str(&output).ok()
    }
}

impl PluginWidgets for DesktopWidgets {
    fn list_widgets(&self) -> Vec<PluginWidgetEntry> {
        let mut entries = Vec::new();
        for plugin in self.registry.installed().into_iter().filter(|item| item.trusted) {
            // 一个插件包可能有多个账号实例：每个实例各列一份卡片
            for instance in self.registry.instances(&plugin.plugin_id) {
                let scope = PluginScope::new(&plugin.plugin_id, &instance.instance_id);
                let Some(value) = self.call(&scope, "widgets", serde_json::json!([])) else {
                    continue;
                };
                let Some(items) = value.as_array() else { continue };
                for item in items {
                    let Some(object) = item.as_object() else { continue };
                    let Some(widget_id) = object.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    entries.push(PluginWidgetEntry {
                        plugin_id: plugin.plugin_id.clone(),
                        instance_id: instance.instance_id.clone(),
                        instance_label: instance.label.clone(),
                        plugin_name: plugin.display_name.clone(),
                        widget_id: widget_id.to_string(),
                        title: object
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        size: object
                            .get("size")
                            .and_then(Value::as_str)
                            .unwrap_or("small")
                            .to_string(),
                    });
                }
            }
        }
        entries
    }

    fn tree(&self, scope: &PluginScope, widget_id: &str) -> Option<Value> {
        self.call(scope, "widgetTree", serde_json::json!([widget_id]))
            .filter(|value| !value.is_null())
    }

    fn action(&self, scope: &PluginScope, action_id: &str, value: Option<&str>) -> ActionResult {
        self.invoker.action(scope, action_id, value)
    }

    fn submit_session(&self, scope: &PluginScope, key: &str, text: &str) -> bool {
        self.invoker.submit_session(scope, key, text)
    }
}
