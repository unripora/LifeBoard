//! `ctx.http.*` 的纯函数工具（无状态，便于单测）。
//!
//! 从 [`super::http`] 拆出：错误分类、文本判定、白名单匹配、表单编码与参数取值。
//! 只做字符串/JSON 处理，不碰网络与会话。

use serde_json::Value;

/// 把 reqwest 错误归类成插件可见的 `lastError` 类型。
pub(super) fn classify_error(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "timeout"
    } else if error.is_connect() {
        "connect"
    } else {
        "other"
    }
}

/// 无 Content-Type 或文本类型按文本处理；图片/音视频/octet-stream 视为二进制。
pub(super) fn is_textual_content(headers: &serde_json::Map<String, Value>) -> bool {
    let Some(content_type) = headers
        .get("content-type")
        .and_then(Value::as_str)
        .map(|value| value.to_ascii_lowercase())
    else {
        return true;
    };
    !(content_type.starts_with("image/")
        || content_type.starts_with("audio/")
        || content_type.starts_with("video/")
        || content_type.contains("octet-stream"))
}

/// 白名单匹配：`*.example.com` 匹配任意子域，其余精确匹配。
pub(super) fn host_allowed(host: &str, allowlist: &[String]) -> bool {
    let target = host.to_ascii_lowercase();
    allowlist.iter().any(|entry| {
        let rule = entry.trim().to_ascii_lowercase();
        if rule.is_empty() {
            return false;
        }
        match rule.strip_prefix("*.") {
            Some(suffix) => target.ends_with(&format!(".{suffix}")),
            None => target == rule,
        }
    })
}

/// 表单编码：支持对象与 `[[key, value]]` 两种入参。
pub(super) fn form_encode(value: &Value) -> Option<String> {
    let pairs: Vec<(String, String)> = match value {
        Value::Object(map) => map
            .iter()
            .map(|(key, value)| (key.clone(), scalar(value)))
            .collect(),
        Value::Array(items) => {
            let mut out = Vec::new();
            for item in items {
                let pair = item.as_array()?;
                let key = pair.first().and_then(Value::as_str)?;
                out.push((key.to_string(), scalar(pair.get(1).unwrap_or(&Value::Null))));
            }
            out
        }
        _ => return None,
    };
    Some(
        pairs
            .into_iter()
            .map(|(key, value)| format!("{}={}", percent(&key), percent(&value)))
            .collect::<Vec<_>>()
            .join("&"),
    )
}

fn scalar(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn percent(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                out.push(byte as char)
            }
            b' ' => out.push('+'),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// 取第 `index` 个字符串参数，空串视为缺省。
pub(super) fn string_at(args: &[Value], index: usize) -> Option<String> {
    args.get(index)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// 把字符串转成 JSON 字面量（用于 `lastError` / `session` / cookie 返回值）。
pub(super) fn quote(text: &str) -> String {
    Value::String(text.to_string()).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 白名单支持通配子域且拒绝后缀伪造() {
        let rules = vec!["api.example.com".to_string(), "*.mi.com".to_string()];
        assert!(host_allowed("api.example.com", &rules));
        assert!(host_allowed("h.mi.com", &rules));
        assert!(!host_allowed("evilmi.com", &rules));
        assert!(!host_allowed("api.example.com.evil.com", &rules));
    }

    #[test]
    fn 表单编码对象与键值数组一致() {
        let object = serde_json::json!({"a": "1 2", "b": 3});
        let pairs = serde_json::json!([["a", "1 2"], ["b", 3]]);
        let encoded = form_encode(&object).unwrap();
        assert_eq!(encoded, form_encode(&pairs).unwrap());
        assert_eq!(encoded, "a=1+2&b=3");
    }
}
