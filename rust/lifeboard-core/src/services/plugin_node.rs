//! 插件节点树归一化（Web 壳出口形状）。
//!
//! 对应 Kotlin 侧两步的合并结果：`JsUiNodeParser.parse` 归一化根形态，
//! `PluginNodeJson.encode` 决定绑定字段落到 JSON 时长什么样。
//!
//! 插件（JS）在节点里用 `{ "binding": "session:<key>:<field>" }` 表示
//! 「这个值交给宿主托管」。Web 壳没有绑定求值通道，如果把对象原样下发，
//! 前端会把它当 React child 渲染并抛
//! `Objects are not valid as a React child (found: object with keys {binding})`。
//! Kotlin 的做法是：绑定值序列化成空值，并用 `bound` / `itemsBound` /
//! `enabledBound` 标记「内容由插件提供」。这里按同样语义做一遍。

use serde_json::{json, Map, Value};

/// 归一化 `detailUi` / `widgetTree` 的根值（不解析绑定）。
///
/// - 数组根：包一层不套卡片的 `column`（与 Kotlin 一致，属便利入口）；
/// - 对象根：递归处理；
/// - 其它（`null` / 字符串 / 数字）：返回 `null`。
pub fn normalize(root: Value) -> Value {
    normalize_with(root, &|_| None)
}

/// 归一化并尝试求值绑定。
///
/// `resolve` 收到绑定引用原文（如 `session:dsh-abc:messages`），返回替换值；
/// 返回 `None` 表示宿主暂时没有值，按「空值 + `bound` 标记」降级。
pub fn normalize_with(root: Value, resolve: &dyn Fn(&str) -> Option<Value>) -> Value {
    match root {
        Value::Array(items) => {
            let children: Vec<Value> = items
                .into_iter()
                .map(|item| walk_node(item, resolve))
                .filter(|node| !node.is_null())
                .collect();
            if children.is_empty() {
                Value::Null
            } else {
                json!({
                    "type": "column",
                    "card": false,
                    "spacing": "NORMAL",
                    "children": children,
                })
            }
        }
        Value::Object(_) => walk_node(root, resolve),
        _ => Value::Null,
    }
}

/// 收集树里所有绑定引用（去重，保持出现顺序）。
///
/// 详情页据此决定要不要去启动会话——只有真的出现 `session:<key>:*` 才启动，
/// 静态页面不该白白建订阅。
pub fn collect_bindings(root: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    fn visit(value: &Value, out: &mut Vec<String>) {
        match value {
            Value::Array(items) => items.iter().for_each(|item| visit(item, out)),
            Value::Object(map) => {
                if let Some(reference) = binding_ref(value) {
                    if !out.iter().any(|item| item == &reference) {
                        out.push(reference);
                    }
                    return;
                }
                for item in map.values() {
                    visit(item, out);
                }
            }
            _ => {}
        }
    }
    visit(root, &mut out);
    out
}

/// 第一个会话键（`session:<key>:<field>` 里的 `<key>`）。
pub fn first_session_key(root: &Value) -> Option<String> {
    collect_bindings(root)
        .into_iter()
        .find_map(|reference| parse_session_ref(&reference).map(|(key, _)| key))
}

/// 解析 `session:<key>:<field>`；其它来源（如 `sessionList`）返回 `None`。
pub fn parse_session_ref(reference: &str) -> Option<(String, String)> {
    let mut parts = reference.splitn(3, ':');
    if parts.next()? != "session" {
        return None;
    }
    let key = parts.next()?.trim();
    let field = parts.next()?.trim();
    if key.is_empty() || field.is_empty() {
        return None;
    }
    Some((key.to_string(), field.to_string()))
}

fn binding_ref(value: &Value) -> Option<String> {
    let Value::Object(object) = value else {
        return None;
    };
    if object.len() != 1 {
        return None;
    }
    object.get("binding")?.as_str().map(str::to_string)
}

/// 是否为一个绑定引用对象（形如 `{ "binding": "source:key:field" }`）。
fn is_binding(value: &Value) -> bool {
    match value {
        Value::Object(object) if object.len() == 1 => {
            object.get("binding").map(Value::is_string).unwrap_or(false)
        }
        _ => false,
    }
}

fn walk_node(value: Value, resolve: &dyn Fn(&str) -> Option<Value>) -> Value {
    let Value::Object(mut map) = value else {
        return Value::Null;
    };
    if !map.get("type").map(Value::is_string).unwrap_or(false) {
        return Value::Null;
    }
    let node_type = map.get("type").and_then(Value::as_str).unwrap_or("").to_string();

    apply_binding_default(&node_type, &mut map, resolve);
    normalize_children(&mut map, "children", resolve);
    normalize_children(&mut map, "fallback", resolve);
    normalize_rows(&mut map, "items", resolve);
    drop_unknown_bindings(&mut map);
    translate_shape(&node_type, &mut map);
    Value::Object(map)
}

/// 把插件契约里的节点形状翻成 Web 壳认识的形状。
///
/// 两处命名不一致来自 Kotlin `PluginNodeJson.encode`（Web 一直按它的输出来渲染）：
/// - 插件写 `statusCard`，编码输出是 `status`；
/// - 插件写 `chart` 字段，编码输出是 `spec`（图表渲染器只读 `spec`）。
fn translate_shape(node_type: &str, map: &mut Map<String, Value>) {
    match node_type {
        "statusCard" => {
            map.insert("type".to_string(), json!("status"));
        }
        "chart" => {
            if let Some(spec) = map.remove("chart") {
                map.insert("spec".to_string(), spec);
            }
        }
        _ => {}
    }
}

/// 已知可绑定的字段落成空值，并打上 Kotlin 同名的标记位。
///
/// 字段与标记的对应关系来自 `PluginNodeJson.encode`：
/// `text.body` / `statusCard.value` / `when.condition` / `chat.messages` /
/// `picker.candidates` 用 `bound`，`list.items` 用 `itemsBound`，
/// `input.enabled` 用 `enabledBound`。
fn apply_binding_default(node_type: &str, map: &mut Map<String, Value>, resolve: &dyn Fn(&str) -> Option<Value>) {
    match node_type {
        "text" => replace_bound(map, "body", json!(""), "bound", resolve),
        "statusCard" => replace_bound(map, "value", json!(""), "bound", resolve),
        "when" => replace_bound(map, "condition", json!(false), "bound", resolve),
        "input" => replace_bound(map, "enabled", json!(false), "enabledBound", resolve),
        "list" => replace_bound(map, "items", json!([]), "itemsBound", resolve),
        "chat" => replace_bound(map, "messages", json!([]), "bound", resolve),
        "picker" => replace_bound(map, "candidates", json!([]), "bound", resolve),
        _ => {}
    }
}

fn replace_bound(
    map: &mut Map<String, Value>,
    field: &str,
    default: Value,
    flag: &str,
    resolve: &dyn Fn(&str) -> Option<Value>,
) {
    let Some(reference) = map.get(field).and_then(binding_ref) else {
        return;
    };
    match resolve(&reference) {
        // 宿主有值：直接落成静态值，前端不需要「由插件提供」提示
        Some(value) => {
            map.insert(field.to_string(), value);
        }
        // 宿主暂时没值：空值 + 标记，前端显示占位而不是崩溃
        None => {
            map.insert(field.to_string(), default);
            map.insert(flag.to_string(), Value::Bool(true));
        }
    }
}

fn normalize_children(map: &mut Map<String, Value>, field: &str, resolve: &dyn Fn(&str) -> Option<Value>) {
    let Some(Value::Array(items)) = map.get(field) else {
        return;
    };
    let children: Vec<Value> = items
        .iter()
        .cloned()
        .map(|item| walk_node(item, resolve))
        .filter(|node| !node.is_null())
        .collect();
    map.insert(field.to_string(), Value::Array(children));
}

/// `list.items` 是「行 → 节点」的二维数组，只对节点层做归一化。
fn normalize_rows(map: &mut Map<String, Value>, field: &str, resolve: &dyn Fn(&str) -> Option<Value>) {
    let Some(Value::Array(rows)) = map.get(field) else {
        return;
    };
    let normalized: Vec<Value> = rows
        .iter()
        .map(|row| match row {
            Value::Array(cells) => Value::Array(
                cells
                    .iter()
                    .cloned()
                    .map(|item| walk_node(item, resolve))
                    .filter(|node| !node.is_null())
                    .collect(),
            ),
            _ => Value::Null,
        })
        .collect();
    map.insert(field.to_string(), Value::Array(normalized));
}

/// 兜底：不在已知字段表里的绑定对象一律置 `null`。
///
/// 宁可少画一块，也不能把 `{binding}` 对象交给 React 渲染而整页崩掉。
fn drop_unknown_bindings(map: &mut Map<String, Value>) {
    let keys: Vec<String> = map
        .iter()
        .filter(|(_, value)| is_binding(value))
        .map(|(key, _)| key.clone())
        .collect();
    for key in keys {
        map.insert(key, Value::Null);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 数组根包成不套卡片的_column() {
        let root = json!([
            { "type": "statusCard", "label": "登录状态", "value": "已登录" },
            { "type": "button", "actionId": "sync", "label": "立即同步" },
        ]);
        let out = normalize(root);
        assert_eq!(out["type"], "column");
        assert_eq!(out["card"], false);
        assert_eq!(out["children"].as_array().map(Vec::len), Some(2));
        // 插件写 statusCard，Web 按 Kotlin 编码的 status 渲染
        assert_eq!(out["children"][0]["type"], "status");
        assert_eq!(out["children"][0]["value"], "已登录");
    }

    #[test]
    fn 图表字段_chart_改名为_spec() {
        let root = json!({
            "type": "chart",
            "title": "近 4 日步数",
            "chart": { "kind": "bar", "bars": [{ "label": "周一", "value": 100 }] },
        });
        let out = normalize(root);
        assert_eq!(out["type"], "chart");
        assert!(out.get("chart").is_none());
        assert_eq!(out["spec"]["kind"], "bar");
        assert_eq!(out["spec"]["bars"][0]["value"], 100);
    }

    #[test]
    fn 聊天绑定落成空数组并标记_bound() {
        let root = json!({
            "type": "chat",
            "id": "messages",
            "messages": { "binding": "session:abc:messages" },
        });
        let out = normalize(root);
        assert_eq!(out["messages"], json!([]));
        assert_eq!(out["bound"], true);
    }

    #[test]
    fn 文本与输入绑定落成空值与禁用态() {
        let root = json!({
            "type": "column",
            "children": [
                { "type": "text", "body": { "binding": "session:abc:status" } },
                { "type": "input", "enabled": { "binding": "session:abc:inputEnabled" } },
            ],
        });
        let out = normalize(root);
        let children = out["children"].as_array().expect("children");
        assert_eq!(children[0]["body"], "");
        assert_eq!(children[0]["bound"], true);
        assert_eq!(children[1]["enabled"], false);
        assert_eq!(children[1]["enabledBound"], true);
    }

    #[test]
    fn 未知字段的绑定对象置_null_而不是原样下发() {
        let root = json!({
            "type": "text",
            "body": "静态文案",
            "detail": { "binding": "session:abc:detail" },
        });
        let out = normalize(root);
        assert_eq!(out["body"], "静态文案");
        assert_eq!(out["detail"], Value::Null);
    }

    #[test]
    fn 缺_type_的节点被丢弃() {
        let root = json!([{ "label": "无类型" }, { "type": "text", "body": "ok" }]);
        let out = normalize(root);
        assert_eq!(out["children"].as_array().map(Vec::len), Some(1));
    }
}
