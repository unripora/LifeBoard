//! 插件卡片（实现核心 `PluginWidgets`）。
//!
//! 卡片清单由插件自查：调用导出的 `widgets()` 得到 `[{id,title,size}]`。
//! 动作与会话提交复用调用器，保证与详情页同一套插件状态。

use super::invoker::DesktopInvoker;
use super::PluginRegistry;
use lifeboard_core::platform::plugin::{
    ActionResult, PluginInvoker, PluginWidgetEntry, PluginWidgets,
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

    fn call(&self, plugin_id: &str, function: &str, args: Value) -> Option<Value> {
        let worker = self.registry.worker_for(plugin_id).ok()?;
        let output = worker.call(function, &args.to_string()).ok()?;
        serde_json::from_str(&output).ok()
    }
}

impl PluginWidgets for DesktopWidgets {
    fn list_widgets(&self) -> Vec<PluginWidgetEntry> {
        let mut entries = Vec::new();
        for plugin in self.registry.installed().into_iter().filter(|item| item.trusted) {
            let Some(value) = self.call(&plugin.plugin_id, "widgets", serde_json::json!([])) else {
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
        entries
    }

    fn tree(&self, plugin_id: &str, widget_id: &str) -> Option<Value> {
        self.call(plugin_id, "widgetTree", serde_json::json!([widget_id]))
            .filter(|value| !value.is_null())
    }

    fn action(&self, plugin_id: &str, action_id: &str, value: Option<&str>) -> ActionResult {
        self.invoker.action(plugin_id, action_id, value)
    }

    fn submit_session(&self, plugin_id: &str, key: &str, text: &str) -> bool {
        self.invoker.submit_session(plugin_id, key, text)
    }
}
