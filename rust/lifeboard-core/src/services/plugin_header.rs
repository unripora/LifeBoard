//! 插件顶栏卡片（`plugin.header.list`）。
//!
//! 插件可选导出 `headerUi()`，返回一组轻量卡片。宿主负责裁剪长度、
//! 校验图标与色调、限制数量，再交给桌面顶栏或 Android 常驻通知渲染。
//!
//! 这里只处理 JSON：桌面与 Android 的插件运行时分别通过 `PluginInvoker`
//! 返回 JSON，核心不感知 JS 引擎。

use crate::platform::plugin::{PluginHost, PluginInstanceInfo, PluginInvoker, PluginScope};
use serde_json::{json, Value};

/// 单插件最多返回的卡片数
const MAX_CARDS_PER_PLUGIN: usize = 4;
/// 全部插件合计上限
const MAX_CARDS_TOTAL: usize = 12;
const MAX_ID: usize = 64;
const MAX_TITLE: usize = 40;
const MAX_VALUE: usize = 16;
const MAX_CAPTION: usize = 24;
const MAX_ACTION: usize = 64;
const MAX_ACTION_VALUE: usize = 128;

/// 宿主级入口动作白名单。与 `actionId` 正交：命中时宿主直接处理，不回传插件。
/// 新增动作必须同步 `js-plugins/types/plugin-contract.d.ts` 与文档。
const LAUNCHES: &[&str] = &["surface"];

/// 宿主内置图标名；与前端 `iconGlyphs.ts` + `iconLibrary.ts`（Tabler 扩充）保持同步。
const ICONS: &[&str] = &[
    // 手写 glyph
    "panel",
    "rules",
    "trend",
    "metrics",
    "remind",
    "notice",
    "plugin",
    "debug",
    "settings",
    "book",
    "weather",
    "steps",
    "heart",
    "sleep",
    "calendar",
    "chart",
    "bell",
    "star",
    "clock",
    "check",
    "plus",
    "dot",
    // Tabler 扩充图标（与 web/src/components/iconLibrary.ts 同名）
    "heart-rate-monitor",
    "activity",
    "walk",
    "run",
    "bike",
    "swimming",
    "bed",
    "moon",
    "sun",
    "pill",
    "thermometer",
    "scale",
    "droplet",
    "wind",
    "cloud",
    "cloud-rain",
    "cloud-storm",
    "umbrella",
    "coffee",
    "apple",
    "leaf",
    "paw",
    "checklist",
    "calendar-event",
    "alarm",
    "hourglass",
    "target",
    "flag",
    "bookmark",
    "sparkles",
    "bell-off",
    "music",
    "headphones",
    "photo",
    "camera",
    "video",
    "movie",
    "book-2",
    "notebook",
    "pencil",
    "palette",
    "file",
    "folder",
    "archive",
    "download",
    "upload",
    "database",
    "chart-bar",
    "chart-line",
    "chart-pie",
    "table",
    "receipt",
    "home",
    "map",
    "map-pin",
    "compass",
    "arrow-up",
    "arrow-down",
    "arrow-left",
    "arrow-right",
    "chevron-down",
    "external-link",
    "minus",
    "x",
    "trash",
    "search",
    "filter",
    "refresh",
    "lock",
    "eye",
    "link",
    "share",
    "info-circle",
    "alert-triangle",
    "circle-check",
    "device-mobile",
    "device-desktop",
    "device-laptop",
    "keyboard",
    "mouse",
    "wifi",
    "battery",
    "server",
    "cpu",
    "robot",
    "user",
    "users",
    "message",
    "mail",
    "phone",
    "send",
    "mood-smile",
];

const TONES: [&str; 4] = ["DEFAULT", "PRIMARY", "WARNING", "ERROR"];

/// 读取并聚合顶栏卡片。
///
/// - `plugin_ids` 为空表示发现全部已信任插件；
/// - 未装配宿主或调用器时返回空数组，不报错；
/// - 单插件返回非法结构时跳过，不影响其它插件。
pub fn list(
    host: Option<&dyn PluginHost>,
    invoker: Option<&dyn PluginInvoker>,
    plugin_ids: Option<&[String]>,
) -> Value {
    let (Some(host), Some(invoker)) = (host, invoker) else {
        return json!({ "cards": [] });
    };

    let filter: Option<std::collections::HashSet<&str>> =
        plugin_ids.map(|ids| ids.iter().map(String::as_str).collect());
    let mut cards = Vec::new();

    for summary in host.refresh().into_iter().filter(|item| item.trusted) {
        if cards.len() >= MAX_CARDS_TOTAL {
            break;
        }
        if let Some(filter) = filter.as_ref() {
            if !filter.contains(summary.plugin_id.as_str()) {
                continue;
            }
        }
        // 一个插件包可以有多个账号实例：每个实例各出一组卡片
        let mut instances = host.instances(&summary.plugin_id);
        if instances.is_empty() {
            instances.push(PluginInstanceInfo::default());
        }
        if !instances.iter().any(|item| item.instance_id.is_empty()) {
            instances.insert(0, PluginInstanceInfo::default());
        }
        // 多账号并行取卡片：某个账号的 headerUi 网络慢时，不把所有账号的耗时串起来
        let scopes: Vec<PluginScope> = instances
            .iter()
            .map(|instance| PluginScope::new(&summary.plugin_id, &instance.instance_id))
            .collect();
        let raws: Vec<Option<Value>> = std::thread::scope(|threads| {
            let handles: Vec<_> = scopes
                .iter()
                .map(|scope| threads.spawn(move || invoker.header_ui(scope)))
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap_or(None))
                .collect()
        });
        for (instance, (scope, raw)) in instances.iter().zip(scopes.iter().zip(raws)) {
            if cards.len() >= MAX_CARDS_TOTAL {
                break;
            }
            let Some(raw) = raw else {
                continue;
            };
            let Some(items) = raw.as_array() else {
                continue;
            };
            for item in items.iter().take(MAX_CARDS_PER_PLUGIN) {
                if cards.len() >= MAX_CARDS_TOTAL {
                    break;
                }
                if let Some(card) = parse_card(
                    item,
                    scope,
                    &summary.display_name,
                    &instance.label,
                ) {
                    cards.push(card);
                }
            }
        }
    }

    json!({ "cards": cards })
}

fn parse_card(
    raw: &Value,
    scope: &PluginScope,
    plugin_name: &str,
    instance_label: &str,
) -> Option<Value> {
    let object = raw.as_object()?;
    let card_id = clean(object.get("id")?.as_str()?, MAX_ID)?;
    let value = clean(object.get("value")?.as_str()?, MAX_VALUE)?;
    let title = object
        .get("title")
        .and_then(Value::as_str)
        .and_then(|text| clean(text, MAX_TITLE))
        .unwrap_or_else(|| card_id.clone());
    let icon = object
        .get("icon")
        .and_then(Value::as_str)
        .filter(|name| ICONS.contains(name))
        .unwrap_or("dot");
    let caption = object
        .get("caption")
        .and_then(Value::as_str)
        .and_then(|text| clean(text, MAX_CAPTION));
    let tone = object
        .get("tone")
        .and_then(Value::as_str)
        .filter(|name| TONES.contains(name))
        .unwrap_or("DEFAULT");
    let action_id = object
        .get("actionId")
        .and_then(Value::as_str)
        .and_then(|text| clean(text, MAX_ACTION));
    let action_value = object
        .get("actionValue")
        .and_then(Value::as_str)
        .and_then(|text| clean(text, MAX_ACTION_VALUE));
    let launch = object
        .get("launch")
        .and_then(Value::as_str)
        .filter(|name| LAUNCHES.contains(name))
        .map(str::to_string);
    // 沉浸页地址不再由入口携带：`surface` 由宿主按实例向运行时解析，
    // 入口只声明「要点开沉浸页」，避免同一地址在顶栏/详情/节点三处各写一份。

    Some(json!({
        "pluginId": scope.plugin_id,
        "instanceId": scope.instance_id,
        "instanceLabel": instance_label,
        "pluginName": plugin_name,
        "cardId": card_id,
        "title": title,
        "icon": icon,
        "value": value,
        "caption": caption,
        "tone": tone,
        "actionId": action_id,
        "actionValue": action_value,
        "launch": launch,
        "error": Value::Null,
    }))
}

/// 去掉控制字符与首尾空白；空串或超长返回 `None`。
fn clean(raw: &str, max_chars: usize) -> Option<String> {
    let filtered: String = raw
        .chars()
        .filter(|ch| !ch.is_control())
        .collect();
    let trimmed = filtered.trim();
    if trimmed.is_empty() || trimmed.chars().count() > max_chars {
        return None;
    }
    Some(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::plugin::{PluginHealth, PluginScope, PluginSummary};
    use serde_json::json;
    use std::collections::BTreeMap;

    struct FakeHost;
    impl PluginHost for FakeHost {
        fn engine_available(&self) -> bool {
            true
        }
        fn refresh(&self) -> Vec<PluginSummary> {
            vec![PluginSummary {
                plugin_id: "p1".into(),
                display_name: "插件一".into(),
                trusted: true,
                ..Default::default()
            }]
        }
        fn pending(&self) -> Vec<crate::platform::plugin::PendingPlugin> {
            vec![]
        }
        fn broken(&self) -> Vec<crate::platform::plugin::PendingPlugin> {
            vec![]
        }
        fn install(&self, _: &str) -> crate::platform::plugin::PluginInstallResult {
            crate::platform::plugin::PluginInstallResult::Failed {
                reason: "no".into(),
            }
        }
        fn confirm_overwrite(&self, _: &str) -> bool {
            false
        }
        fn discard_staged(&self) {}
        fn trust(&self, _: &str, _: &[String]) -> bool {
            false
        }
        fn revoke_trust(&self, _: &str) -> bool {
            false
        }
        fn uninstall(&self, _: &str, _: bool) -> bool {
            false
        }
        fn clear_plugin_data(&self, _: &str) -> bool {
            false
        }
        fn uninstall_pending(&self, _: &str) -> bool {
            false
        }
    }

    struct FakeInvoker(Value);
    impl PluginInvoker for FakeInvoker {
        fn health(&self, _: &PluginScope) -> Option<PluginHealth> {
            None
        }
        fn auth_state(&self, _: &PluginScope) -> Option<crate::platform::plugin::AuthState> {
            None
        }
        fn detail_ui(&self, _: &PluginScope) -> Option<Value> {
            None
        }
        fn header_ui(&self, _: &PluginScope) -> Option<Value> {
            Some(self.0.clone())
        }
        fn collect_now(&self, _: &PluginScope) -> crate::platform::plugin::CollectOutcome {
            crate::platform::plugin::CollectOutcome::NoData
        }
        fn login(
            &self,
            _: &PluginScope,
            _: &str,
            _: &BTreeMap<String, String>,
        ) -> crate::platform::plugin::LoginResult {
            crate::platform::plugin::LoginResult::Success
        }
        fn logout(&self, _: &PluginScope) {}
        fn action(
            &self,
            _: &PluginScope,
            _: &str,
            _: Option<&str>,
        ) -> crate::platform::plugin::ActionResult {
            crate::platform::plugin::ActionResult::Done
        }
        fn submit_session(&self, _: &PluginScope, _: &str, _: &str) -> bool {
            false
        }
    }

    #[test]
    fn 解析并裁剪卡片() {
        let invoker = FakeInvoker(json!([
            {
                "id": "book",
                "title": "藏书",
                "icon": "book",
                "value": "128",
                "caption": "本",
                "tone": "PRIMARY",
                "actionId": "open"
            },
            { "id": "", "value": "x" },
            { "id": "bad", "value": "超长超长超长超长超长超长超长超长超长" }
        ]));
        let out = list(Some(&FakeHost), Some(&invoker), None);
        let cards = out["cards"].as_array().unwrap();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0]["icon"], "book");
        assert_eq!(cards[0]["tone"], "PRIMARY");
    }

    #[test]
    fn launch白名单透传() {
        let invoker = FakeInvoker(json!([
            { "id": "music", "value": "播放中", "launch": "surface", "actionId": "ignored" },
            { "id": "bad", "value": "1", "launch": "shell.exec" },
        ]));
        let out = list(Some(&FakeHost), Some(&invoker), None);
        let cards = out["cards"].as_array().unwrap();
        assert_eq!(cards.len(), 2);
        assert_eq!(cards[0]["launch"], "surface");
        // launch 与 actionId 同时存在时两者都透传，由宿主端决定优先级
        assert_eq!(cards[0]["actionId"], "ignored");
        // 白名单外的值回退 null，插件无法伪造宿主动作
        assert!(cards[1]["launch"].is_null());
    }

    #[test]
    fn 未知图标与色调回退() {
        let invoker = FakeInvoker(json!([
            { "id": "x", "value": "1", "icon": "unknown", "tone": "WAT" }
        ]));
        let out = list(Some(&FakeHost), Some(&invoker), None);
        assert_eq!(out["cards"][0]["icon"], "dot");
        assert_eq!(out["cards"][0]["tone"], "DEFAULT");
    }

    #[test]
    fn 未装配时返回空() {
        assert_eq!(list(None, None, None), json!({ "cards": [] }));
    }

    #[test]
    fn 过滤插件id() {
        let invoker = FakeInvoker(json!([{ "id": "x", "value": "1" }]));
        let out = list(Some(&FakeHost), Some(&invoker), Some(&["other".to_string()]));
        assert!(out["cards"].as_array().unwrap().is_empty());
    }

    struct MultiHost;
    impl PluginHost for MultiHost {
        fn engine_available(&self) -> bool {
            true
        }
        fn refresh(&self) -> Vec<PluginSummary> {
            vec![PluginSummary {
                plugin_id: "p1".into(),
                display_name: "插件一".into(),
                trusted: true,
                ..Default::default()
            }]
        }
        fn pending(&self) -> Vec<crate::platform::plugin::PendingPlugin> {
            vec![]
        }
        fn broken(&self) -> Vec<crate::platform::plugin::PendingPlugin> {
            vec![]
        }
        fn install(&self, _: &str) -> crate::platform::plugin::PluginInstallResult {
            crate::platform::plugin::PluginInstallResult::Failed {
                reason: "no".into(),
            }
        }
        fn confirm_overwrite(&self, _: &str) -> bool {
            false
        }
        fn discard_staged(&self) {}
        fn trust(&self, _: &str, _: &[String]) -> bool {
            false
        }
        fn revoke_trust(&self, _: &str) -> bool {
            false
        }
        fn uninstall(&self, _: &str, _: bool) -> bool {
            false
        }
        fn clear_plugin_data(&self, _: &str) -> bool {
            false
        }
        fn uninstall_pending(&self, _: &str) -> bool {
            false
        }
        fn instances(&self, _: &str) -> Vec<crate::platform::plugin::PluginInstanceInfo> {
            vec![
                crate::platform::plugin::PluginInstanceInfo {
                    instance_id: "inst_a".into(),
                    label: "甲".into(),
                },
                crate::platform::plugin::PluginInstanceInfo {
                    instance_id: "inst_b".into(),
                    label: "乙".into(),
                },
            ]
        }
    }

    /// 把收到的作用域实例 id 回填到卡片 value，便于断言每实例各自求值。
    struct ScopedInvoker;
    impl PluginInvoker for ScopedInvoker {
        fn health(&self, _: &PluginScope) -> Option<PluginHealth> {
            None
        }
        fn auth_state(&self, _: &PluginScope) -> Option<crate::platform::plugin::AuthState> {
            None
        }
        fn detail_ui(&self, _: &PluginScope) -> Option<Value> {
            None
        }
        fn header_ui(&self, scope: &PluginScope) -> Option<Value> {
            let value = if scope.is_default() {
                "default".to_string()
            } else {
                scope.instance_id.clone()
            };
            Some(json!([{ "id": "x", "value": value }]))
        }
        fn collect_now(&self, _: &PluginScope) -> crate::platform::plugin::CollectOutcome {
            crate::platform::plugin::CollectOutcome::NoData
        }
        fn login(
            &self,
            _: &PluginScope,
            _: &str,
            _: &BTreeMap<String, String>,
        ) -> crate::platform::plugin::LoginResult {
            crate::platform::plugin::LoginResult::Success
        }
        fn logout(&self, _: &PluginScope) {}
        fn action(
            &self,
            _: &PluginScope,
            _: &str,
            _: Option<&str>,
        ) -> crate::platform::plugin::ActionResult {
            crate::platform::plugin::ActionResult::Done
        }
        fn submit_session(&self, _: &PluginScope, _: &str, _: &str) -> bool {
            false
        }
    }

    #[test]
    fn 每个实例各出一张卡片() {
        let out = list(Some(&MultiHost), Some(&ScopedInvoker), None);
        let cards = out["cards"].as_array().unwrap();
        // host 只给了两个实例，默认实例由服务兜底补上
        assert_eq!(cards.len(), 3);
        let mut pairs: Vec<(String, String)> = cards
            .iter()
            .map(|card| {
                (
                    card["instanceId"].as_str().unwrap().to_string(),
                    card["value"].as_str().unwrap().to_string(),
                )
            })
            .collect();
        pairs.sort();
        assert_eq!(
            pairs,
            vec![
                (String::new(), "default".to_string()),
                ("inst_a".to_string(), "inst_a".to_string()),
                ("inst_b".to_string(), "inst_b".to_string()),
            ]
        );
    }
}
