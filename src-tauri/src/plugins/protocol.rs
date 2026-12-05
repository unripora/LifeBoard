//! 插件网页的自定义协议（`lbplugin`）。
//!
//! ## 为什么需要它
//!
//! `srcDoc` 模式要把整页内联成一个字符串塞进 iframe：Vite / React 的构建产物
//! （`index.html` + `assets/*.js` + `*.css`）在 1.5 MB 上限内装不下，而且 ES module
//! 的相对 import 无法内联。改由 WebView 自己按 URL 请求后，插件网页就和普通站点
//! 一样：相对路径、module、字体、动态 import、`fetch('./data.json')` 全部可用。
//!
//! ## URL 形态
//!
//! `http://lbplugin.localhost/<pluginId>/<path>`
//!
//! Windows/WebView2 只认 http(s)，Tauri 也把自定义 scheme 映射成这个形态，所以
//! 前端直接写这个地址；Rust 侧只看 `uri.path()`，不依赖 host，跨平台一致。
//!
//! ## 隔离
//!
//! iframe 保持 `sandbox="allow-scripts"`（**不加** `allow-same-origin`），文档是
//! opaque origin：插件之间、插件与宿主之间都不同源。代价是该 origin 下
//! `localStorage` / Cookie 不可用（要持久化必须走宿主），换来零串扰。
//!
//! 相对路径资源不受影响——URL 解析用的是 document URL，不是 origin；`fetch` 与
//! module script 需要 CORS，所以响应统一带 `Access-Control-Allow-Origin: *`。

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use tauri::http::{Request, Response, StatusCode};
use tauri::Manager;

use crate::platform::files;

/// 引导脚本源码，与前端 `web/src/plugin-iframe/runtime-source.js` 是同一个文件。
const RUNTIME_SOURCE: &str =
    include_str!("../../../web/src/plugin-iframe/runtime-source.js");

/// 与前端 `FRAME_CALL_TIMEOUT_MS` 对齐；协议模式下前端 bundle 里的常量到不了这里，
/// 所以单独写一份并在这里注释出处。
const RUNTIME_TIMEOUT_MS: u64 = 30_000;

/// 外链脚本的路径（相对于协议 origin）。
const RUNTIME_PATH: &str = "__lb/runtime.js";

/// 插件网页文档的 CSP。
///
/// 文档是 opaque origin，`'self'` 匹配不到任何东西，能用的只有显式协议源。
/// `connect-src` **只放行协议自身**：页面因此无法直接出网，要请求外部接口必须
/// 走 `ctx.http`（受 manifest `httpAllowlist` 约束）。这是本文件唯一的安全边界，
/// 改动时不要为了「方便」把 `https:` 加回来——那等于绕过白名单。
const PAGE_CSP: &str = "default-src http://lbplugin.localhost data: blob:; \
script-src http://lbplugin.localhost 'unsafe-inline' 'unsafe-eval' blob:; \
style-src http://lbplugin.localhost 'unsafe-inline'; \
img-src http://lbplugin.localhost data: blob:; \
font-src http://lbplugin.localhost data:; \
media-src http://lbplugin.localhost data: blob:; \
connect-src http://lbplugin.localhost; \
worker-src http://lbplugin.localhost blob:;";

/// 解压后的归档缓存：`archive_name -> (mtime, files)`。
///
/// `files::read_archive` 每次调用都会把整个 zip 解到内存。一个 Vite 产物有几十个
/// chunk，按请求各解一次不可接受，所以按 mtime 缓存；插件覆盖安装后 mtime 变化，
/// 缓存自然失效。
type ArchiveMap = BTreeMap<String, Vec<u8>>;

fn cache() -> &'static Mutex<HashMap<String, (SystemTime, Arc<ArchiveMap>)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (SystemTime, Arc<ArchiveMap>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 协议入口。
pub fn handle<R: tauri::Runtime>(
    ctx: &tauri::UriSchemeContext<'_, R>,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let path = request.uri().path().trim_start_matches('/');

    // 引导脚本：所有插件共用同一份，和 pluginId 无关
    if path == RUNTIME_PATH {
        return respond(
            runtime_script().as_bytes().to_vec(),
            "text/javascript; charset=utf-8",
            false,
        );
    }

    // 自检页不依赖任何插件包：用来验证协议本身与 opaque origin 下的加载行为
    if let Some(rest) = path.strip_prefix("__selftest/") {
        return selftest(rest);
    }

    let Some((plugin_id, asset)) = path.split_once('/') else {
        return fail(StatusCode::BAD_REQUEST, "路径需要 /<插件 id>/<资源>");
    };
    if plugin_id.is_empty() || asset.is_empty() {
        return fail(StatusCode::BAD_REQUEST, "路径不完整");
    }

    // 核心还没装配好（启动瞬间）或插件宿主未启用时不提供网页
    let app = ctx.app_handle();
    let registry = app
        .state::<crate::core_host::HostState>()
        .wait_ready(Duration::from_millis(300))
        .ok()
        .and_then(|core| core.plugin_registry());
    let Some(registry) = registry else {
        return fail(StatusCode::SERVICE_UNAVAILABLE, "核心尚未就绪");
    };
    let Some(entry) = registry.find_trusted(plugin_id) else {
        return fail(StatusCode::NOT_FOUND, "插件未信任或未安装");
    };

    serve(&entry.archive_name, plugin_id, asset)
}

/// 从归档里取一个 `web/**` 静态资源。
fn serve(archive_name: &str, plugin_id: &str, asset: &str) -> Response<Vec<u8>> {
    // 拒绝 `..`、绝对路径、盘符；归档条目名本身也过这道检查，双保险
    if !files::is_safe_entry_name(asset) {
        return fail(StatusCode::BAD_REQUEST, "非法资源路径");
    }

    let archive = match read_archive_cached(archive_name) {
        Ok(archive) => archive,
        Err(message) => {
            crate::log_line(&format!("plugin {plugin_id}: 网页协议读包失败：{message}"));
            return fail(StatusCode::INTERNAL_SERVER_ERROR, "读取插件包失败");
        }
    };

    // 只服务 web/ 下的资源。入口文件兼容「没有 web 目录、index.html 在包根」的包，
    // 这是 `DesktopWeb::page` 早就支持的形态；其余一律不回退，避免泄露 manifest 等包根文件。
    let bytes = archive.get(&format!("web/{asset}")).or_else(|| {
        if asset == "index.html" {
            archive.get("index.html")
        } else {
            None
        }
    });

    let Some(bytes) = bytes else {
        return fail(StatusCode::NOT_FOUND, "资源不存在");
    };

    // 文档要注入引导脚本。协议模式下页面由 WebView 直接请求，宿主拿不到字符串，
    // 所以注入只能在这一层做——这也是插件作者不用改任何东西的原因。
    if is_document(asset) {
        let html = String::from_utf8_lossy(bytes);
        let injected = inject_runtime(&html, plugin_id);
        return respond(injected.into_bytes(), "text/html; charset=utf-8", true);
    }

    respond(bytes.clone(), content_type(asset), false)
}

fn runtime_script() -> &'static str {
    static SCRIPT: OnceLock<String> = OnceLock::new();
    SCRIPT.get_or_init(|| RUNTIME_SOURCE.replace("__LB_TIMEOUT__", &RUNTIME_TIMEOUT_MS.to_string()))
}

/// 把 `<script src="/__lb/runtime.js" data-p="<id>">` 插到页面最前面。
///
/// 顺序与前端 `injectFrameRuntime` 一致：`<head>` 之后 → `<html>` 之后 → 前置。
/// 必须早于插件自己的脚本，否则页面顶层的 `window.lifeboard.call` 会先撞上 undefined。
fn inject_runtime(html: &str, plugin_id: &str) -> String {
    let tag = format!(
        r#"<script data-p="{}" src="/{}"></script>"#,
        escape_attr(plugin_id),
        RUNTIME_PATH
    );
    if let Some(index) = find_tag_end(html, "<head") {
        return format!("{}{}{}", &html[..index], tag, &html[index..]);
    }
    if let Some(index) = find_tag_end(html, "<html") {
        return format!("{}{}{}", &html[..index], tag, &html[index..]);
    }
    format!("{tag}{html}")
}

/// 找到以 `prefix` 开头的第一个标签的结束位置（跳过引号里的 `>`）。
fn find_tag_end(html: &str, prefix: &str) -> Option<usize> {
    let lower = html.to_ascii_lowercase();
    let start = lower.find(prefix)?;
    let mut quote: Option<u8> = None;
    for (index, byte) in html.as_bytes().iter().enumerate().skip(start) {
        match *byte {
            b'"' | b'\'' => {
                if quote == Some(*byte) {
                    quote = None;
                } else if quote.is_none() {
                    quote = Some(*byte);
                }
            }
            b'>' if quote.is_none() => return Some(index + 1),
            _ => {}
        }
    }
    None
}

fn escape_attr(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn read_archive_cached(archive_name: &str) -> Result<Arc<ArchiveMap>, String> {
    let path = files::archive_path(archive_name)?;
    let mtime = std::fs::metadata(&path)
        .and_then(|meta| meta.modified())
        .ok();

    if let Some(mtime) = mtime {
        if let Some((cached_at, files)) = cache()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(archive_name)
            .cloned()
        {
            if cached_at == mtime {
                return Ok(files);
            }
        }
    }

    let files = Arc::new(files::read_archive(archive_name)?);
    if let Some(mtime) = mtime {
        cache()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(archive_name.to_string(), (mtime, files.clone()));
    }
    Ok(files)
}

fn is_document(asset: &str) -> bool {
    let ext = asset.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    ext == "html" || ext == "htm"
}

fn content_type(asset: &str) -> &'static str {
    let ext = asset.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" | "mp4" => "audio/mp4",
        _ => "application/octet-stream",
    }
}

fn respond(body: Vec<u8>, content_type: &str, document: bool) -> Response<Vec<u8>> {
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", content_type)
        // opaque origin 的请求带 `Origin: null`，module / fetch 都要过 CORS
        .header("Access-Control-Allow-Origin", "*")
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        // 开发期要能立刻看到插件改动；缓存由上面的归档缓存负责，不必再让 WebView 存一份
        .header("Cache-Control", "no-store");
    if document {
        builder = builder.header("Content-Security-Policy", PAGE_CSP);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| fail(StatusCode::INTERNAL_SERVER_ERROR, "构造响应失败"))
}

fn fail(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Access-Control-Allow-Origin", "*")
        .header("Cache-Control", "no-store")
        .body(message.as_bytes().to_vec())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// 自检页：不依赖插件包，验证「协议可达 + 相对资源 + module + fetch + 存储隔离」
// ---------------------------------------------------------------------------

const SELFTEST_HTML: &str = r#"<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="./a.css">
</head>
<body>
<div id="out" class="probe">loading</div>
<script type="module" src="./main.js"></script>
</body>
</html>
"#;

const SELFTEST_CSS: &str = "body { background: rgb(12, 34, 56); }\n.probe { color: rgb(240, 200, 10); }\n";

const SELFTEST_JS: &str = r#"const out = document.getElementById('out')
const facts = {
  origin: self.origin,
  base: document.baseURI,
  styleLoaded: getComputedStyle(document.body).backgroundColor,
}
try { localStorage.setItem('probe', '1'); facts.storage = 'available' }
catch (error) { facts.storage = 'blocked:' + error.name }
try {
  const response = await fetch('./data.json')
  facts.fetch = response.ok ? JSON.stringify(await response.json()) : 'http:' + response.status
} catch (error) { facts.fetch = 'error:' + error.message }
out.textContent = JSON.stringify(facts)
document.title = 'selftest-done'
"#;

const SELFTEST_JSON: &str = r#"{"ok":true,"from":"lbplugin"}"#;

fn selftest(rest: &str) -> Response<Vec<u8>> {
    match rest {
        "index.html" => respond(SELFTEST_HTML.as_bytes().to_vec(), "text/html; charset=utf-8", true),
        "a.css" => respond(SELFTEST_CSS.as_bytes().to_vec(), "text/css; charset=utf-8", false),
        "main.js" => respond(SELFTEST_JS.as_bytes().to_vec(), "text/javascript; charset=utf-8", false),
        "data.json" => respond(SELFTEST_JSON.as_bytes().to_vec(), "application/json; charset=utf-8", false),
        _ => fail(StatusCode::NOT_FOUND, "未知自检资源"),
    }
}
