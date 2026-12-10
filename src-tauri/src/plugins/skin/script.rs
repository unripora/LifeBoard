//! 皮肤脚本包装：严格 origin 检查后才执行 JSON 内嵌的插件源码。

pub(super) fn wrap_script(
    id: &str,
    origin: &str,
    script: Option<&str>,
    style: Option<&str>,
) -> String {
    let origin = serde_json::to_string(origin).unwrap_or_else(|_| "\"\"".to_string());
    let script = script
        .map(|text| serde_json::to_string(text).unwrap_or_else(|_| "null".to_string()))
        .unwrap_or_else(|| "null".to_string());
    let style = style
        .map(|text| serde_json::to_string(text).unwrap_or_else(|_| "null".to_string()))
        .unwrap_or_else(|| "null".to_string());
    let mark = serde_json::to_string(&format!("__lb_skin_{id}")).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r#"(() => {{
  "use strict";
  try {{
    const expected = {origin};
    const hostOrigins = ["https://appassets.lifeboard.local", "http://tauri.localhost", "https://tauri.localhost"];
    const current = String((window.location && window.location.origin) || "");
    if (current !== expected) return;
    if (hostOrigins.indexOf(current) >= 0) return;
    const mark = {mark};
    if (window[mark]) return;
    window[mark] = true;
    const styleText = {style};
    if (styleText !== null) {{
      const applyStyle = () => {{
        try {{
          if (document.getElementById("lb-skin-style")) return;
          const el = document.createElement("style");
          el.id = "lb-skin-style";
          el.textContent = styleText;
          (document.head || document.documentElement || document.body).appendChild(el);
        }} catch (error) {{ console.error("[lifeboard] skin style", error); }}
      }};
      if (document.head || document.documentElement) applyStyle();
      else document.addEventListener("DOMContentLoaded", applyStyle, {{ once: true }});
    }}
    const code = {script};
    if (code !== null && code !== "") (0, eval)(code);
  }} catch (error) {{ console.error("[lifeboard] skin", error); }}
}})();"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 包装脚本内嵌源码不能逃逸前置检查() {
        let source = "})(); alert(1); (() => {";
        let wrapped = wrap_script("page-1", "http://127.0.0.1:17402", Some(source), Some("body{color:red}"));
        assert!(wrapped.contains("current !== expected"));
        let encoded = serde_json::to_string(source).unwrap();
        assert!(wrapped.contains(&format!("const code = {encoded};")));
        assert_eq!(wrapped.matches(source).count(), 1);
    }

    #[test]
    fn 无样式时返回安全占位() {
        let wrapped = wrap_script("page-2", "http://127.0.0.1:1", None, None);
        assert!(wrapped.contains("const styleText = null"));
        assert!(!wrapped.contains("eval(null"));
    }
}
