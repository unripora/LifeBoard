//! 插件网页入口与受控网络（实现核心 `PluginWeb`）。
//!
//! 网页资源从插件包内的 `web/` 目录读取；`http.fetch` 与 `ctx.http.*`
//! 共用 manifest 白名单规则。非 2xx 仍算 `ok=true`，状态码交给插件判断。

use super::http_codec::host_allowed;
use super::PluginRegistry;
use crate::platform::files;
use lifeboard_core::platform::plugin::{
    PagePurpose, PluginScope, PluginWeb, PluginWebPage, PluginWebRequest, PluginWebResult,
};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Instant;
const MAX_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS: u64 = 15_000;
/// 内联后的页面上限（与 Kotlin `MAX_PAGE_BYTES` 一致）。
const MAX_PAGE_BYTES: usize = 1_536 * 1024;
/// 与 reqwest 默认策略相同的最大跳数
const MAX_REDIRECTS: usize = 10;

/// 按插件实例隔离的 Cookie 会话；网页入口与本地代理共用注册表里的同一份实例，
/// 同一实例自动带 Cookie，不同实例互不可见；撤销信任、卸载与清数据时清除。
pub struct PluginCookieJars {
    inner: Mutex<HashMap<String, Arc<reqwest::cookie::Jar>>>,
}

impl PluginCookieJars {
    pub fn new() -> Self {
        Self { inner: Mutex::new(HashMap::new()) }
    }

    /// 取（必要时创建）某个插件实例自己的 CookieJar。
    pub fn jar(&self, scope: &PluginScope) -> Arc<reqwest::cookie::Jar> {
        let mut guard = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        guard
            .entry(scope.key())
            .or_insert_with(|| Arc::new(reqwest::cookie::Jar::default()))
            .clone()
    }

    /// 丢弃某个实例的会话。
    pub fn clear_scope(&self, scope: &PluginScope) {
        self.inner
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&scope.key());
    }

    /// 丢弃该插件的全部实例会话；之后的新请求从空 Cookie 开始。
    pub fn clear(&self, plugin_id: &str) {
        let prefix = format!("{plugin_id}#");
        self.inner
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|key, _| !key.starts_with(&prefix));
    }
}

impl Default for PluginCookieJars {
    fn default() -> Self { Self::new() }
}

/// 把包内的相对资源内联进 HTML。
///
/// 插件 iframe 用 `srcDoc` 加载，origin 不透明：相对路径的 CSS/脚本/图片取不到，
/// 这里以 `entry` 所在目录为基准写进文档；外链、`data:`、绝对路径与 `..` 引用保留原样。
/// 把相对资源内联成 data URI（srcdoc 时代）。
///
/// 桌面端已改用 `lbplugin` 协议按 URL 加载（`protocol.rs`），这里只剩单测在用；
/// 保留是为了不动 `repository_tests` 里已经覆盖到的边界（跳过外链、畸形标签原样返回）。
#[allow(dead_code)]
pub(crate) fn inline_assets(html: &str, entry: &str, files: &BTreeMap<String, Vec<u8>>) -> String {
    let base = entry.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
    let mut out = String::with_capacity(html.len());
    let mut pos = 0;
    while let Some(offset) = html[pos..].find('<') {
        let start = pos + offset;
        let Some(end) = tag_end(html, start + 1) else { break };
        out.push_str(&html[pos..start]);
        let unchanged = (html[start..end].to_string(), end);
        let (text, next) =
            rewrite_tag(&html[start..end], html, end, base, files).unwrap_or(unchanged);
        out.push_str(&text);
        pos = next;
    }
    out.push_str(&html[pos..]);
    out
}

/// 返回 `from` 之后第一个 `>` 的下标（跳过引号内的 `>`）。
fn tag_end(html: &str, from: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut quote = 0u8;
    for (index, byte) in bytes.iter().enumerate().skip(from) {
        match *byte {
            b'"' | b'\'' if quote == 0 => quote = *byte,
            b'>' if quote == 0 => return Some(index + 1),
            current if quote == current => quote = 0,
            _ => {}
        }
    }
    None
}

/// 取开始标签的名字；不是开始标签时返回空串。
fn tag_name(tag: &str) -> &str {
    let rest = tag[1..].trim_start_matches(|ch: char| ch.is_ascii_whitespace());
    let len = rest
        .bytes()
        .take_while(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
        .count();
    &rest[..len]
}

/// 开始标签里某个带引号属性的（值，值起点，值终点）；不认无引号写法。
fn attr_value<'a>(tag: &'a str, wanted: &str) -> Option<(&'a str, usize, usize)> {
    let bytes = tag.as_bytes();
    let name_end = |byte: u8| byte.is_ascii_whitespace() || matches!(byte, b'=' | b'>' | b'/');
    let mut index = 1;
    while index < bytes.len() && !name_end(bytes[index]) {
        index += 1;
    }
    while index < bytes.len() {
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index >= bytes.len() || bytes[index] == b'>' || bytes[index] == b'/' {
            return None;
        }
        let name_start = index;
        while index < bytes.len() && !name_end(bytes[index]) {
            index += 1;
        }
        let name = &tag[name_start..index];
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index >= bytes.len() || bytes[index] != b'=' {
            continue;
        }
        index += 1;
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        let quote = *bytes.get(index)?;
        if quote != b'"' && quote != b'\'' {
            // 无引号的值：跳过，继续找下一个属性
            while index < bytes.len() && !bytes[index].is_ascii_whitespace() && bytes[index] != b'>'
            {
                index += 1;
            }
            continue;
        }
        let value_start = index + 1;
        index = value_start;
        while index < bytes.len() && bytes[index] != quote {
            index += 1;
        }
        if index >= bytes.len() {
            return None;
        }
        if name.eq_ignore_ascii_case(wanted) {
            return Some((&tag[value_start..index], value_start, index));
        }
        index += 1;
    }
    None
}

/// `from` 起（跳过空白）若是 `</script ...>`，返回其后的下标。
fn closing_script_end(html: &str, from: usize) -> Option<usize> {
    let rest = html.get(from..)?.trim_start();
    let offset = html.len() - rest.len();
    if !rest.get(..8)?.eq_ignore_ascii_case("</script") {
        return None;
    }
    html[offset..].find('>').map(|index| offset + index + 1)
}

/// 包内相对路径解析；外链、绝对路径与穿越引用返回 `None`。
fn local_path(base: &str, reference: &str) -> Option<String> {
    let value = reference.trim();
    let skip = value.is_empty()
        || ["http://", "https://", "//", "data:", "/"]
            .iter()
            .any(|prefix| value.starts_with(prefix))
        || value.contains("..");
    if skip {
        return None;
    }
    let clean = value.strip_prefix("./").unwrap_or(value);
    Some(if base.is_empty() { clean.to_string() } else { format!("{base}/{clean}") })
}

/// 扩展名到 MIME；未知类型返回 `None`（保留原标签）。
fn mime_of(path: &str) -> Option<&'static str> {
    match path.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "css" => Some("text/css"),
        "js" | "mjs" => Some("text/javascript"),
        "svg" => Some("image/svg+xml"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "woff" => Some("font/woff"),
        "woff2" => Some("font/woff2"),
        _ => None,
    }
}

/// 解析标签里的相对资源为包内内容；外链或文件缺失返回 `None`。
fn resolve<'a>(tag: &str, attribute: &str, base: &str, files: &'a BTreeMap<String, Vec<u8>>) -> Option<&'a [u8]> {
    let reference = attr_value(tag, attribute)?.0;
    files.get(&local_path(base, reference)?).map(Vec::as_slice)
}
/// 重写一个开始标签；`None` 表示保持原标签。
fn rewrite_tag(tag: &str, html: &str, end: usize, base: &str, files: &BTreeMap<String, Vec<u8>>) -> Option<(String, usize)> {
    if tag.as_bytes().get(1) == Some(&b'/') {
        return None;
    }
    let name = tag_name(tag);
    if name.eq_ignore_ascii_case("link") {
        let rel = attr_value(tag, "rel")?;
        if !rel.0.to_ascii_lowercase().contains("stylesheet") {
            return None;
        }
        let text = String::from_utf8_lossy(resolve(tag, "href", base, files)?);
        return Some((format!("<style>\n{text}\n</style>"), end));
    }
    if name.eq_ignore_ascii_case("script") {
        let text = String::from_utf8_lossy(resolve(tag, "src", base, files)?);
        // 内联后原来的结束标签也由这里一并吃掉；找不到 `</script>` 就保持原样
        let close = closing_script_end(html, end)?;
        return Some((format!("<script>\n{text}\n</script>"), close));
    }
    if name.eq_ignore_ascii_case("img") {
        let src = attr_value(tag, "src")?;
        let path = local_path(base, src.0)?;
        let mime = mime_of(&path)?;
        let encoded =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, files.get(&path)?);
        let mut replaced = tag.to_string();
        replaced.replace_range(src.1..src.2, &format!("data:{mime};base64,{encoded}"));
        return Some((replaced, end));
    }
    None
}

/// 跟随重定向，但每一跳都重新校验 scheme 与域名白名单。
///
/// reqwest 默认策略会无条件跟随 3xx，白名单只拦得住首个 URL：
/// 白名单内的站点一个 302 就能把请求带到内网或任意域名（SSRF）。
pub(crate) fn allowlist_redirect_policy(allowlist: Vec<String>) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error(format!("重定向次数超过 {MAX_REDIRECTS} 次"));
        }
        let url = attempt.url();
        let scheme_ok = url.scheme() == "http" || url.scheme() == "https";
        let host = url.host_str().unwrap_or("").to_string();
        if scheme_ok && host_allowed(&host, &allowlist) {
            attempt.follow()
        } else {
            attempt.error(format!("重定向目标不在白名单：{host}"))
        }
    })
}

/// 读取响应体，超过 `max` 字节即中止。
///
/// 先按 Content-Length 预判，再用 `take(max + 1)` 流式读取：
/// 不会先把超大（或无 Content-Length 的）响应整个读进内存再判断。
pub(crate) fn read_body_capped(
    response: reqwest::blocking::Response,
    max: usize,
) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let too_large = || format!("响应体超过 {} MiB 上限", max / 1024 / 1024);
    if response.content_length().map(|len| len > max as u64).unwrap_or(false) {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    response
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取响应体失败：{error}"))?;
    if bytes.len() > max {
        return Err(too_large());
    }
    Ok(bytes)
}

/// reqwest 错误连同底层原因（如重定向被白名单拦截的说明）一起展示。
pub(crate) fn describe_error(error: &reqwest::Error) -> String {
    match std::error::Error::source(error) {
        Some(source) => format!("{error}（{source}）"),
        None => error.to_string(),
    }
}

/// 插件网页/受控网络后端。
pub struct DesktopWeb {
    registry: Arc<PluginRegistry>,
}

impl DesktopWeb {
    pub fn new(registry: Arc<PluginRegistry>) -> Self {
        Self { registry }
    }
}

impl DesktopWeb {
    /// 调插件运行时 `webPage({ budgetMs, route })`，返回它给出的 external。
    ///
    /// 运行时只允许在 `surface` 用途下调用；失败、超时与未实现都返回 `None`，
    /// 由调用方回退到 manifest/包内页面。超时会由 worker 隔离该实例本代运行时。
    /// `route` 只透传：怎么拼进地址由插件决定，宿主不猜站点路由。
    fn runtime_external(
        &self,
        plugin_id: &str,
        instance_id: &str,
        budget_ms: u32,
        route: &str,
    ) -> Option<String> {
        let started = Instant::now();
        let scope = PluginScope::new(plugin_id, instance_id);
        let worker = match self.registry.worker_for(&scope) {
            Ok(worker) => worker,
            Err(error) => {
                crate::log_line(&format!("plugin webPage {plugin_id}: {error}"));
                return None;
            }
        };
        if worker.is_poisoned() {
            return None;
        }
        let elapsed = started.elapsed().as_millis() as u32;
        if elapsed >= budget_ms {
            return None;
        }
        let remaining = budget_ms - elapsed;
        // 空 route 不输出该字段：保持旧调用形状，老插件看到的就是原本的入参
        let args = if route.is_empty() {
            serde_json::json!([{ "budgetMs": remaining }]).to_string()
        } else {
            serde_json::json!([{ "budgetMs": remaining, "route": route }]).to_string()
        };
        match worker.call_with_deadline("webPage", &args, u64::from(remaining)) {
            Ok(output) => {
                let trimmed = output.trim();
                if trimmed.is_empty() || trimmed == "null" || trimmed == "undefined" {
                    return None;
                }
                let value: serde_json::Value = serde_json::from_str(trimmed).ok()?;
                value
                    .get("external")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|url| !url.is_empty())
                    .map(str::to_string)
            }
            Err(error) => {
                crate::log_line(&format!("plugin webPage {plugin_id}: {error}"));
                None
            }
        }
    }

    /// 调插件运行时 `webConfig(instanceId)`，返回它给出的配置对象。
    ///
    /// 与 [Self::runtime_external] 同一条截止逻辑：未加载、未实现、抛错、
    /// 超时与返回 `null` 都返回 `None`，由调用方把 `config` 填成 null。
    fn runtime_config(
        &self,
        plugin_id: &str,
        instance_id: &str,
        budget_ms: u32,
    ) -> Option<serde_json::Value> {
        let started = Instant::now();
        let scope = PluginScope::new(plugin_id, instance_id);
        let worker = match self.registry.worker_for(&scope) {
            Ok(worker) => worker,
            Err(error) => {
                crate::log_line(&format!("plugin webConfig {plugin_id}: {error}"));
                return None;
            }
        };
        if worker.is_poisoned() {
            return None;
        }
        let elapsed = started.elapsed().as_millis() as u32;
        if elapsed >= budget_ms {
            return None;
        }
        let remaining = budget_ms - elapsed;
        // 插件签名是 `webConfig(ctx, instanceId)`：ctx 由运行时注入，实参只有 instanceId
        let args = serde_json::json!([instance_id]).to_string();
        match worker.call_with_deadline("webConfig", &args, u64::from(remaining)) {
            Ok(output) => {
                let trimmed = output.trim();
                if trimmed.is_empty() || trimmed == "null" || trimmed == "undefined" {
                    return None;
                }
                serde_json::from_str(trimmed).ok()
            }
            Err(error) => {
                crate::log_line(&format!("plugin webConfig {plugin_id}: {error}"));
                None
            }
        }
    }
}

impl PluginWeb for DesktopWeb {
    fn page(&self, plugin_id: &str) -> Option<PluginWebPage> {
        let entry = self.registry.find_trusted(plugin_id)?;
        let skin_digest = entry.package.manifest.skin.as_ref().map(|skin| skin.digest.clone());
        let surface_effects = entry.package.manifest.surface_effects.to_json();
        let surface_chrome = entry.package.manifest.surface_chrome.to_json();
        // manifest 显式声明的外部网址优先：它不在插件包里，由 iframe 直接加载
        // （不挂 sandbox，因此没有引导脚本、也没有桥）。校验已在 manifest 解析时做完。
        if let Some(external) = entry.package.manifest.web_external.clone() {
            return Some(PluginWebPage {
                entry: String::new(),
                html: String::new(),
                external: Some(external),
                package_fingerprint: Some(entry.package.content_hash.clone()),
                skin_declaration_digest: skin_digest,
                surface_effects,
                surface_chrome,
                http_allowlist: entry.package.manifest.http_allowlist.clone(),
            });
        }
        let archive = files::read_archive(&entry.archive_name).ok()?;
        for candidate in ["web/index.html", "index.html"] {
            let Some(bytes) = archive.get(candidate) else {
                continue;
            };
            // 桌面端页面由 `lbplugin` 协议按 URL 加载（见 `protocol.rs`），这里只回答
            // 「有没有网页入口」，不再把资源内联进 html。
            //
            // 内联是 srcdoc 时代的产物：Vite/React 的 `index.html` + `assets/*.js`
            // 内联后必然超过 MAX_PAGE_BYTES，会把本可正常加载的页面判成不可用。
            // `html` 字段因此固定为空串，前端不应再读它。
            if bytes.len() > MAX_PAGE_BYTES {
                crate::log_line(&format!(
                    "plugin {plugin_id}: 页面 {} KB，超过 {} KB 上限",
                    bytes.len() / 1024,
                    MAX_PAGE_BYTES / 1024
                ));
                return None;
            }
            return Some(PluginWebPage {
                entry: candidate.to_string(),
                html: String::new(),
                external: None,
                package_fingerprint: Some(entry.package.content_hash.clone()),
                skin_declaration_digest: skin_digest,
                surface_effects,
                surface_chrome,
                http_allowlist: entry.package.manifest.http_allowlist.clone(),
            });
        }
        None
    }

    fn page_for(
        &self,
        plugin_id: &str,
        instance_id: &str,
        purpose: PagePurpose,
        budget_ms: u32,
    ) -> Option<PluginWebPage> {
        self.page_for_route(plugin_id, instance_id, purpose, budget_ms, "")
    }

    fn page_for_route(
        &self,
        plugin_id: &str,
        instance_id: &str,
        purpose: PagePurpose,
        budget_ms: u32,
        route: &str,
    ) -> Option<PluginWebPage> {
        if purpose == PagePurpose::Surface {
            // `surface` 才调用运行时钩子；结果不在这里做信任判断之外的处理，
            // 地址合法性由核心统一校验并按 view 优先级回退。
            if let Some(entry) = self.registry.find_trusted(plugin_id) {
                let skin_digest =
                    entry.package.manifest.skin.as_ref().map(|skin| skin.digest.clone());
                let surface_effects = entry.package.manifest.surface_effects.to_json();
                let surface_chrome = entry.package.manifest.surface_chrome.to_json();
                if let Some(external) =
                    self.runtime_external(plugin_id, instance_id, budget_ms, route)
                {
                    return Some(PluginWebPage {
                        entry: String::new(),
                        html: String::new(),
                        external: Some(external),
                        package_fingerprint: Some(entry.package.content_hash.clone()),
                        skin_declaration_digest: skin_digest,
                        surface_effects,
                        surface_chrome,
                        http_allowlist: entry.package.manifest.http_allowlist.clone(),
                    });
                }
            }
        }
        self.page(plugin_id)
    }

    fn config(&self, scope: &PluginScope, budget_ms: u32) -> Option<serde_json::Value> {
        // 未信任的插件不调用：与 `page` / `page_for` 的 `find_trusted` 同一道闸
        self.registry.find_trusted(&scope.plugin_id)?;
        self.runtime_config(&scope.plugin_id, &scope.instance_id, budget_ms)
    }

    fn fetch(&self, scope: &PluginScope, request: &PluginWebRequest) -> PluginWebResult {
        let plugin_id = scope.plugin_id.as_str();
        let Some(entry) = self.registry.find_trusted(plugin_id) else {
            return failure("插件未信任或未加载");
        };
        let url = match reqwest::Url::parse(request.url.trim()) {
            Ok(url) if url.scheme() == "http" || url.scheme() == "https" => url,
            _ => return failure("url 不合法，只支持 http/https"),
        };
        if entry.package.manifest.http_allowlist.is_empty() {
            return failure("插件未在 manifest 声明网络白名单（httpAllowlist）");
        }
        if !host_allowed(url.host_str().unwrap_or(""), &entry.package.manifest.http_allowlist) {
            return failure(&format!(
                "域名不在白名单：{}",
                url.host_str().unwrap_or("")
            ));
        }

        let timeout = request
            .timeout_ms
            .map(|value| value.clamp(1_000, 60_000) as u64)
            .unwrap_or(DEFAULT_TIMEOUT_MS);
        let client = match reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_millis(timeout))
            .redirect(allowlist_redirect_policy(
                entry.package.manifest.http_allowlist.clone(),
            ))
            // 同一实例复用同一份 Cookie 会话；不同实例互不共享
            .cookie_provider(self.registry.cookies().jar(scope))
            .build()
        {
            Ok(client) => client,
            Err(error) => return failure(&format!("创建 HTTP 客户端失败：{error}")),
        };
        let method = reqwest::Method::from_bytes(request.method.trim().to_uppercase().as_bytes())
            .unwrap_or(reqwest::Method::GET);
        let mut builder = client.request(method, url);
        let mut headers = reqwest::header::HeaderMap::new();
        for (key, value) in &request.headers {
            if let (Ok(name), Ok(value)) = (
                reqwest::header::HeaderName::from_bytes(key.as_bytes()),
                reqwest::header::HeaderValue::from_str(value),
            ) {
                headers.insert(name, value);
            }
        }
        builder = builder.headers(headers);
        if let Some(body) = &request.body {
            builder = builder.body(body.clone());
        }
        match builder.send() {
            Ok(response) => {
                let status = response.status().as_u16();
                let mut header_map = BTreeMap::new();
                for (key, value) in response.headers() {
                    header_map.insert(
                        key.as_str().to_ascii_lowercase(),
                        value.to_str().unwrap_or("").to_string(),
                    );
                }
                let textual = header_map
                    .get("content-type")
                    .map(|value| {
                        !(value.starts_with("image/")
                            || value.starts_with("audio/")
                            || value.starts_with("video/")
                            || value.contains("octet-stream"))
                    })
                    .unwrap_or(true);
                let bytes = match read_body_capped(response, MAX_RESPONSE_BYTES) {
                    Ok(bytes) => bytes,
                    Err(message) => return failure(&message),
                };
                let body = if textual {
                    String::from_utf8_lossy(&bytes).into_owned()
                } else {
                    String::new()
                };
                let body_base64 = if textual {
                    None
                } else {
                    Some(base64::Engine::encode(
                        &base64::engine::general_purpose::STANDARD,
                        &bytes,
                    ))
                };
                PluginWebResult {
                    ok: true,
                    status: status as i64,
                    headers: header_map,
                    body,
                    body_base64,
                    error: None,
                }
            }
            Err(error) => failure(&describe_error(&error)),
        }
    }
}

fn failure(message: &str) -> PluginWebResult {
    PluginWebResult {
        ok: false,
        status: 0,
        headers: BTreeMap::new(),
        body: String::new(),
        body_base64: None,
        error: Some(message.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::{allowlist_redirect_policy, describe_error, read_body_capped};
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// 起一个只回固定响应的本地服务，返回端口。
    fn serve_once(response: String) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(response.as_bytes());
            }
        });
        port
    }

    #[test]
    fn 重定向到白名单外域名被拦截() {
        let port = serve_once(
            "HTTP/1.1 302 Found\r\nLocation: http://localhost:1/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .into(),
        );
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .redirect(allowlist_redirect_policy(vec!["127.0.0.1".into()]))
            .build()
            .unwrap();
        let error = client
            .get(format!("http://127.0.0.1:{port}/"))
            .send()
            .expect_err("白名单外的重定向必须失败");
        assert!(error.is_redirect(), "{error}");
        assert!(describe_error(&error).contains("localhost"), "{}", describe_error(&error));
    }

    #[test]
    fn 响应体超限按content_length预判与流式中止() {
        let client = reqwest::blocking::Client::builder().no_proxy().build().unwrap();
        // 声明长度超限：不读体直接拒绝
        let port = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n".into(),
        );
        let response = client.get(format!("http://127.0.0.1:{port}/")).send().unwrap();
        assert!(read_body_capped(response, 10).unwrap_err().contains("上限"));

        // 无 Content-Length（读到连接关闭）：流式读到上限即中止
        let port = serve_once(format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{}",
            "x".repeat(64)
        ));
        let response = client.get(format!("http://127.0.0.1:{port}/")).send().unwrap();
        assert!(read_body_capped(response, 10).unwrap_err().contains("上限"));

        // 未超限：原样返回
        let port = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello".into(),
        );
        let response = client.get(format!("http://127.0.0.1:{port}/")).send().unwrap();
        assert_eq!(read_body_capped(response, 10).unwrap(), b"hello");
    }
}
