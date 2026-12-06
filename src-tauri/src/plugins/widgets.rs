//! 插件卡片（实现核心 `PluginWidgets`）。
//!
//! 卡片由 `detailUi` 返回的节点树声明：`column` / `chart` 上的 `widget` 字段
//! 既用于列出可添加的卡片，也用于按 `widgetId` 取回页签要渲染的子树。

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
}

impl PluginWidgets for DesktopWidgets {
    fn list_widgets(&self) -> Vec<PluginWidgetEntry> {
        let mut entries = Vec::new();
        for plugin in self.registry.installed().into_iter().filter(|item| item.trusted) {
            // 一个插件包可能有多个账号实例：每个实例各列一份卡片
            for instance in self.registry.instances(&plugin.plugin_id) {
                let scope = PluginScope::new(&plugin.plugin_id, &instance.instance_id);
                // 与手册及安卓实现一致：卡片声明在 detailUi 节点树的 `widget` 字段上，
                // 不是独立的 `widgets()` 导出。
                let Some(root) = self.invoker.detail_ui(&scope) else {
                    continue;
                };
                for (widget_id, title, size) in collect_widgets(&root) {
                    let duplicated = entries.iter().any(|entry: &PluginWidgetEntry| {
                        entry.plugin_id == plugin.plugin_id
                            && entry.instance_id == instance.instance_id
                            && entry.widget_id == widget_id
                    });
                    if duplicated {
                        continue;
                    }
                    entries.push(PluginWidgetEntry {
                        plugin_id: plugin.plugin_id.clone(),
                        instance_id: instance.instance_id.clone(),
                        instance_label: instance.label.clone(),
                        plugin_name: plugin.display_name.clone(),
                        widget_id,
                        title: if title.trim().is_empty() {
                            plugin.display_name.clone()
                        } else {
                            title
                        },
                        size,
                    });
                }
            }
        }
        entries
    }

    fn tree(&self, scope: &PluginScope, widget_id: &str) -> Option<Value> {
        // 手册约定：页签卡片重新调用 detailUi，再按 widgetId 取回对应子树
        let root = self.invoker.detail_ui(scope)?;
        find_widget(&root, widget_id)
    }

    fn action(&self, scope: &PluginScope, action_id: &str, value: Option<&str>) -> ActionResult {
        self.invoker.action(scope, action_id, value)
    }

    fn submit_session(&self, scope: &PluginScope, key: &str, text: &str) -> bool {
        self.invoker.submit_session(scope, key, text)
    }
}

/// 递归收集 `column` / `chart` 节点上声明的外置卡片，顺序与详情树一致。
fn collect_widgets(root: &Value) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    visit(root, &mut out);
    out
}

fn visit(value: &Value, out: &mut Vec<(String, String, String)>) {
    match value {
        Value::Array(items) => {
            for item in items {
                visit(item, out);
            }
        }
        Value::Object(object) => {
            if matches!(
                object.get("type").and_then(Value::as_str),
                Some("column") | Some("chart")
            ) {
                if let Some(widget) = object.get("widget").and_then(Value::as_object) {
                    if let Some(id) = widget.get("id").and_then(Value::as_str) {
                        out.push((
                            id.to_string(),
                            widget
                                .get("title")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            widget
                                .get("size")
                                .and_then(Value::as_str)
                                .unwrap_or("small")
                                .to_string(),
                        ));
                    }
                }
            }
            for child in object.values() {
                visit(child, out);
            }
        }
        _ => {}
    }
}

/// 按 widgetId 找回声明它的节点，返回整棵子树。
fn find_widget(root: &Value, widget_id: &str) -> Option<Value> {
    match root {
        Value::Array(items) => items.iter().find_map(|item| find_widget(item, widget_id)),
        Value::Object(object) => {
            let matched = matches!(
                object.get("type").and_then(Value::as_str),
                Some("column") | Some("chart")
            ) && object
                .get("widget")
                .and_then(Value::as_object)
                .and_then(|widget| widget.get("id"))
                .and_then(Value::as_str)
                == Some(widget_id);
            if matched {
                return Some(root.clone());
            }
            object
                .values()
                .find_map(|child| find_widget(child, widget_id))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{collect_widgets, find_widget};
    use serde_json::json;

    #[test]
    fn 从详情节点树收集外置卡片() {
        let root = json!({
            "type": "column",
            "children": [
                { "type": "column", "widget": { "id": "daily", "title": "日常", "size": "large" } },
                { "type": "chart", "widget": { "id": "trend", "title": "", "size": "small" } },
                { "type": "text", "body": "不参与" }
            ]
        });
        assert_eq!(
            collect_widgets(&root),
            vec![
                ("daily".to_string(), "日常".to_string(), "large".to_string()),
                ("trend".to_string(), String::new(), "small".to_string()),
            ]
        );
    }

    #[test]
    fn 按卡片标识找回子树() {
        let root = json!({
            "type": "column",
            "children": [
                { "type": "column", "widget": { "id": "daily" }, "title": "日常" },
                { "type": "column", "widget": { "id": "other" } }
            ]
        });
        let found = find_widget(&root, "daily").expect("应能找到");
        assert_eq!(found["title"], json!("日常"));
        assert!(find_widget(&root, "missing").is_none());
    }
}
