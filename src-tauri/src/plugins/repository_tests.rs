//! 插件仓库黄金用例（阶段 C1）。
//!
//! 用临时 HOME + 真实 ZIP 包夹具，验证安装/信任/撤销/卸载与摘要字段；
//! 若仓库自带真实插件包，再做一次「扫描 + 信任」回归（不执行 JS）。

use super::repository::PluginRepository;
use super::web::{inline_assets, DesktopWeb};
use super::PluginRegistry;
use lifeboard_core::platform::plugin::{
    PluginHost, PluginInstallResult, PluginScope, PluginWeb, PluginWebRequest,
};
use lifeboard_core::platform::{SecretCodec, SettingsStore};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use zip::write::SimpleFileOptions;

/// 依赖 `USERPROFILE` 的测试必须串行，避免互相覆盖临时目录。
static ENV_LOCK: Mutex<()> = Mutex::new(());

/// 测试用内存设置（键值语义与 `SettingsStore` 一致）。
#[derive(Default)]
struct MemorySettings(Mutex<BTreeMap<String, String>>);

impl SettingsStore for MemorySettings {
    fn contains(&self, key: &str) -> bool {
        self.0.lock().unwrap().contains_key(key)
    }
    fn get(&self, key: &str) -> String {
        self.0.lock().unwrap().get(key).cloned().unwrap_or_default()
    }
    fn put(&self, key: &str, value: &str) {
        self.0
            .lock()
            .unwrap()
            .insert(key.to_string(), value.to_string());
    }
}

/// 测试用明文编解码（与 DPAPI 无关，只为装配）。
struct PlainCodec;

impl SecretCodec for PlainCodec {
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        Ok(plain.to_vec())
    }
    fn open(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
        Ok(sealed.to_vec())
    }
}

/// 临时 HOME 下装配插件仓库（数据库 + 内存设置 + 明文编解码）。
fn test_registry(root: &Path) -> (Arc<PluginRegistry>, PluginRepository) {
    let db = Arc::new(lifeboard_core::db::Db::open(root.join("lifeboard.db")).unwrap());
    // Phase 3 起盘点走 DB 优先：先把旧 js-plugins 包一次性迁移进 v26 表（与生产启动一致）
    let _ = crate::platform::migration::migrate_legacy_storage_from_snapshot(&db, BTreeMap::new());
    let settings: Arc<dyn SettingsStore> = Arc::new(MemorySettings::default());
    let registry = PluginRegistry::with_app(db, settings, Arc::new(PlainCodec), None);
    let repo = PluginRepository::new(registry.clone());
    (registry, repo)
}

fn unique_home(prefix: &str) -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let root = std::env::temp_dir().join(format!("{prefix}_{stamp}"));
    std::fs::create_dir_all(root.join(".lifeboard").join("js-plugins")).unwrap();
    std::env::set_var("USERPROFILE", &root);
    std::env::set_var("HOME", &root);
    root
}

fn write_archive(dir: &Path, id: &str, version: &str, version_code: i64) -> PathBuf {
    let path = dir.join(format!("{id}.jsplugin"));
    let file = std::fs::File::create(&path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default();
    let manifest = serde_json::json!({
        "schemaVersion": 1,
        "id": id,
        "name": format!("插件{id}"),
        "version": version,
        "versionCode": version_code,
        "entry": "main.js",
        "apiVersion": 1,
        "lifecycle": "onDemand",
        "httpAllowlist": ["api.example.com"],
        "metrics": [{
            "metricKey": "steps",
            "bucket": "day",
            "displayName": "步数",
            "unit": "步",
            "aggregate": "sum"
        }],
        "credentialSpec": [{
            "name": "token",
            "displayName": "令牌",
            "required": true,
            "secret": true
        }]
    });
    writer.start_file("manifest.json", options).unwrap();
    writer.write_all(manifest.to_string().as_bytes()).unwrap();
    writer.start_file("main.js", options).unwrap();
    writer
        .write_all(b"export function fetch() { return { status: 'empty' }; }")
        .unwrap();
    writer.finish().unwrap();
    path
}

/// 与 [`write_archive`] 相同，但不写入 manifest 声明的入口脚本。
fn write_archive_without_entry(dir: &Path, id: &str, version: &str, version_code: i64) -> PathBuf {
    let path = dir.join(format!("{id}-{version}-broken.jsplugin"));
    let file = std::fs::File::create(&path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default();
    let manifest = serde_json::json!({
        "schemaVersion": 1,
        "id": id,
        "name": format!("插件{id}"),
        "version": version,
        "versionCode": version_code,
        "entry": "main.js",
        "apiVersion": 1,
        "lifecycle": "onDemand",
        "httpAllowlist": ["api.example.com"],
        "metrics": [{
            "metricKey": "steps",
            "bucket": "day",
            "displayName": "步数",
            "unit": "步",
            "aggregate": "sum"
        }]
    });
    writer.start_file("manifest.json", options).unwrap();
    writer.write_all(manifest.to_string().as_bytes()).unwrap();
    writer.finish().unwrap();
    path
}

/// 带 `web/` 入口与相对资源的包；白名单由调用方指定（本地服务测试用）。
fn write_web_archive(dir: &Path, id: &str, allowlist: &[&str]) -> PathBuf {
    let path = dir.join(format!("{id}.jsplugin"));
    let file = std::fs::File::create(&path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default();
    let manifest = serde_json::json!({
        "schemaVersion": 1, "id": id, "name": format!("插件{id}"),
        "version": "1.0.0", "versionCode": 1, "entry": "main.js", "apiVersion": 1,
        "lifecycle": "onDemand", "httpAllowlist": allowlist, "metrics": []
    });
    writer.start_file("manifest.json", options).unwrap();
    writer.write_all(manifest.to_string().as_bytes()).unwrap();
    writer.start_file("main.js", options).unwrap();
    let entry = b"export function fetch() { return { status: 'empty' }; }";
    writer.write_all(entry).unwrap();
    writer.start_file("web/index.html", options).unwrap();
    let html = br#"<link rel="stylesheet" href="app.css"><script src="app.js"></script><img src="logo.png">"#;
    writer.write_all(html).unwrap();
    writer.start_file("web/app.css", options).unwrap();
    writer.write_all(b"body{color:#111}").unwrap();
    writer.start_file("web/logo.png", options).unwrap();
    writer.write_all(&[0x89, b'P', b'N', b'G']).unwrap();
    writer.finish().unwrap();
    path
}

/// 只声明外部网页入口的包：没有 `web/index.html`，页面来自 manifest 的网址。
fn write_external_archive(dir: &Path, id: &str, url: &str) -> PathBuf {
    let path = dir.join(format!("{id}.jsplugin"));
    let file = std::fs::File::create(&path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default();
    let manifest = serde_json::json!({
        "schemaVersion": 1, "id": id, "name": format!("插件{id}"),
        "version": "1.0.0", "versionCode": 1, "entry": "main.js", "apiVersion": 1,
        "lifecycle": "onDemand", "metrics": [],
        "web": { "external": url }
    });
    writer.start_file("manifest.json", options).unwrap();
    writer.write_all(manifest.to_string().as_bytes()).unwrap();
    writer.start_file("main.js", options).unwrap();
    writer.write_all(b"export function fetch() { return { status: 'empty' }; }").unwrap();
    writer.finish().unwrap();
    path
}

fn fetch_request(url: &str) -> PluginWebRequest {
    PluginWebRequest {
        url: url.to_string(), method: "GET".to_string(), headers: BTreeMap::new(),
        body: None, timeout_ms: Some(3_000),
    }
}

/// 本地服务：记录每个请求的 Cookie 头，首个响应下发 `Set-Cookie`。
fn serve_cookie_echo(requests: usize) -> (u16, std::sync::mpsc::Receiver<Option<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for index in 0..requests {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let mut raw = Vec::new();
            let mut buffer = [0u8; 1024];
            while !raw.windows(4).any(|window| window == b"\r\n\r\n") {
                match stream.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => raw.extend_from_slice(&buffer[..read]),
                }
            }
            let text = String::from_utf8_lossy(&raw);
            let cookie = text.lines().find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("cookie")
                    .then(|| value.trim().to_string())
            });
            let _ = sender.send(cookie);
            let set_cookie = if index == 0 { "Set-Cookie: sid=abc; Path=/\r\n" } else { "" };
            let body = format!("ok{index}");
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\n{set_cookie}Connection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes());
        }
    });
    (port, receiver)
}

#[test]
fn 安装到卸载全流程与摘要字段对齐() {
    let _guard = ENV_LOCK.lock().unwrap();
    let root = unique_home("lifeboard_parity");
    let plugins_root = root.join(".lifeboard").join("js-plugins");
    let archive = write_archive(&plugins_root, "demo", "1.2.0", 12);

    let (_, repo) = test_registry(&root);

    // 已放入包但未信任：进入 pending，refresh 不展示
    let pending = repo.pending();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].package_name, "demo");
    assert!(!pending[0].unsigned);
    assert!(repo.refresh().is_empty());

    // 同版本包已存在：安装返回冲突而不是覆盖
    match repo.install(archive.to_string_lossy().as_ref()) {
        PluginInstallResult::Conflict {
            package_name,
            incoming_version_name,
            existing_version_name,
        } => {
            assert_eq!(package_name, "demo");
            assert_eq!(incoming_version_name, "1.2.0");
            assert_eq!(existing_version_name, "1.2.0");
        }
        other => panic!("应返回冲突，实际：{other:?}"),
    }

    // 信任后摘要字段与 manifest 对齐
    assert!(repo.trust("demo", &[]));
    let list = repo.refresh();
    assert_eq!(list.len(), 1);
    let summary = &list[0];
    assert_eq!(summary.plugin_id, "demo");
    assert_eq!(summary.display_name, "插件demo");
    assert_eq!(summary.version_name, "1.2.0");
    assert_eq!(summary.metric_count, 1);
    assert!(summary.trusted);
    assert!(summary.needs_login);
    assert_eq!(summary.signature_hashes.len(), 1);
    assert!(
        summary.signature_hashes[0]
            .chars()
            .all(|ch| !ch.is_ascii_lowercase()),
        "内容哈希签名应为大写"
    );

    // 撤销只停用：包仍在，trusted=false
    assert!(repo.revoke_trust("demo"));
    let stopped = repo.refresh();
    assert_eq!(stopped.len(), 1);
    assert!(!stopped[0].trusted);

    // 卸载并清数据：包与列表都消失
    assert!(repo.uninstall("demo", true));
    assert!(repo.refresh().is_empty());
    assert!(!archive.exists());
}

/// 确认覆盖时要重放安装期的全部校验：暂存文件在等待确认期间可能被换成一个
/// 入口脚本缺失的包，落盘后运行时永远起不来。
#[test]
fn 确认覆盖拒绝缺少入口脚本的暂存包() {
    let _guard = ENV_LOCK.lock().unwrap();
    let root = unique_home("lifeboard_overwrite_entry");
    let plugins_root = root.join(".lifeboard").join("js-plugins");
    let incoming_dir = root.join("incoming");
    std::fs::create_dir_all(&incoming_dir).unwrap();
    // 已安装 1.0.0；待覆盖 2.0.0 合法包
    let _installed = write_archive(&plugins_root, "demo", "1.0.0", 1);
    let incoming = write_archive(&incoming_dir, "demo", "2.0.0", 2);

    let (_, repo) = test_registry(&root);

    match repo.install(incoming.to_string_lossy().as_ref()) {
        PluginInstallResult::Conflict { .. } => {}
        other => panic!("应返回冲突，实际：{other:?}"),
    }

    // 模拟「确认前暂存文件被换掉」：同一 id，但包里没有 manifest 声明的入口脚本
    let staging = root.join(".lifeboard").join("staging");
    let staged = std::fs::read_dir(&staging)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .find(|path| path.is_file())
        .expect("应存在暂存文件");
    let bad = write_archive_without_entry(&incoming_dir, "demo", "2.0.0", 2);
    std::fs::copy(&bad, &staged).unwrap();

    assert!(
        !repo.confirm_overwrite("demo"),
        "缺少入口脚本的暂存包不能落盘"
    );
    assert!(!staged.exists(), "被拒绝的暂存文件要清理掉");

    // 未信任的包在 pending 里，refresh 只返回已信任包
    let pending = repo.pending();
    assert_eq!(pending.len(), 1, "被拒绝的覆盖不能写坏已安装包");
    assert_eq!(pending[0].version_name, "1.0.0", "原包不能被错误覆盖");
}

/// `uninstall_pending` 的 archiveName 来自页面：穿越名必须被拒，目录外的文件不能被删。
#[test]
fn 删除待信任包拒绝路径穿越() {
    let _guard = ENV_LOCK.lock().unwrap();
    let root = unique_home("lifeboard_traversal");
    let plugins_root = root.join(".lifeboard").join("js-plugins");
    let archive = write_archive(&plugins_root, "demo", "1.0.0", 1);
    // 受害目录：`plugins_root/../../Documents`，以及同名文件 `Documents.x`
    let victim = root.join("Documents");
    std::fs::create_dir_all(&victim).unwrap();
    std::fs::write(victim.join("keep.txt"), b"keep").unwrap();
    std::fs::write(root.join("Documents.x"), b"keep").unwrap();

    let (_, repo) = test_registry(&root);

    for bad in ["..\\..\\Documents.x", "../../Documents.x", "other.jsplugin"] {
        assert!(!repo.uninstall_pending(bad), "{bad:?} 不应被删除");
    }
    assert!(victim.join("keep.txt").is_file(), "目录外的文件被删除了");
    assert!(root.join("Documents.x").is_file(), "目录外的文件被删除了");
    assert!(archive.is_file(), "pending 包不应被误删");

    // 列表里的真实条目仍可删除
    assert!(repo.uninstall_pending("demo.jsplugin"));
    assert!(!archive.exists());
}

/// 用仓库自带的真实插件包做扫描/信任回归（不执行 JS，只读 manifest 与包结构）。
#[test]
fn 真实插件包可扫描并信任() {
    let _guard = ENV_LOCK.lock().unwrap();
    let source = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("js-plugins");
    let archives = [
        "com.lifeboard.plugin.dsh.jsplugin",
        "com.lifeboard.plugin.mihealth.jsplugin",
    ];
    if !archives.iter().all(|name| source.join(name).is_file()) {
        return; // 仓库里没有真实包时跳过，避免误报
    }

    let root = unique_home("lifeboard_real");
    let plugins_root = root.join(".lifeboard").join("js-plugins");
    let mut expected = Vec::new();
    for name in archives {
        std::fs::copy(source.join(name), plugins_root.join(name)).unwrap();
        expected.push(
            lifeboard_core::plugins::package::load(&source.join(name))
                .unwrap()
                .manifest
                .id,
        );
    }
    expected.sort();

    let (_, repo) = test_registry(&root);

    let mut pending: Vec<String> = repo
        .pending()
        .into_iter()
        .map(|item| item.package_name)
        .collect();
    pending.sort();
    assert_eq!(pending, expected, "未信任的真实包应全部进入 pending");

    for id in &expected {
        assert!(repo.trust(id, &[]), "信任 {id} 失败");
    }
    let list = repo.refresh();
    assert_eq!(list.len(), expected.len());
    for summary in &list {
        assert!(summary.trusted);
        assert!(
            summary.metric_count > 0,
            "{} 应声明至少一个指标",
            summary.plugin_id
        );
        assert!(
            summary.signature_hashes[0]
                .chars()
                .all(|ch| !ch.is_ascii_lowercase()),
            "内容哈希签名应为大写"
        );
    }
}

/// 内联三类标签、包根入口、跳过规则、缺失资源与未知图片类型。
#[test]
fn 网页内联相对资源并跳过外链绝对路径与穿越引用() {
    let mut files: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    files.insert("web/app.css".into(), b"body{}".to_vec());
    files.insert("web/app.js".into(), b"run();".to_vec());
    files.insert("web/logo.png".into(), vec![0x89, b'P', b'N', b'G']);
    files.insert("web/b.bmp".into(), b"bmp".to_vec());
    files.insert("root.css".into(), b"h1{}".to_vec());

    let source = r#"<LINK REL='stylesheet' HREF='./app.css'><SCRIPT SRC="app.js"></SCRIPT><IMG SRC="logo.png">"#;
    let inlined = inline_assets(source, "web/index.html", &files);
    assert!(inlined.contains("<style>\nbody{}\n</style>"), "{inlined}");
    assert!(inlined.contains("<script>\nrun();\n</script>"), "{inlined}");
    assert!(inlined.contains("data:image/png;base64,"), "{inlined}");
    assert!(!inlined.contains("app.css"), "{inlined}");

    // 入口在包根：相对资源按包根解析；未知图片类型保留原标签
    let root = inline_assets(r#"<link rel="stylesheet" href="root.css"><img src="web/b.bmp">"#, "index.html", &files);
    assert!(root.contains("<style>\nh1{}\n</style>"), "{root}");
    assert!(root.contains(r#"<img src="web/b.bmp">"#), "{root}");

    // 外链、协议相对、data:、绝对路径、穿越引用与缺失文件都不动
    let skipped = r#"<link rel="stylesheet" href="http://x/a.css"><link rel="stylesheet" href="//x/a.css"><link rel="stylesheet" href="data:text/css,x"><link rel="stylesheet" href="/a.css"><link rel="stylesheet" href="../a.css"><link rel="stylesheet" href="missing.css">"#;
    assert_eq!(inline_assets(skipped, "web/index.html", &files), skipped);

    // 畸形标签不能死循环或越界
    for malformed in ["<img src=\"x", "<link rel=", "<script src='a'>", "<"] {
        assert_eq!(inline_assets(malformed, "web/index.html", &files), malformed);
    }
}

/// 撤销信任必须让网页入口与代理白名单同时失效，但管理路径仍能看到停用插件。
#[test]
fn 撤销信任后网页与代理白名单同时收口() {
    let _guard = ENV_LOCK.lock().unwrap();
    let root = unique_home("lifeboard_revoke_web");
    let plugins_root = root.join(".lifeboard").join("js-plugins");
    let _archive = write_web_archive(&plugins_root, "webby", &["127.0.0.1"]);

    let (registry, repo) = test_registry(&root);
    assert_eq!(repo.pending().len(), 1, "包应先进入待信任列表");
    assert!(repo.trust("webby", &[]));

    let web = DesktopWeb::new(registry.clone());
    let page = web.page("webby").expect("已信任插件应能打开网页");
    // 页面由 `lbplugin` 协议按 URL 加载，`html` 固定空串（内联是 srcdoc 时代的做法）
    assert_eq!(page.entry, "web/index.html");
    assert!(page.external.is_none());
    assert!(page.html.is_empty());
    let proxy = crate::proxy_host::build_proxy(registry.clone());
    assert_eq!(proxy.allowlist("webby").manifest, vec!["127.0.0.1".to_string()]);

    assert!(repo.revoke_trust("webby"));
    assert!(!registry.find("webby").unwrap().trusted, "管理路径仍应看到停用插件");
    assert!(registry.find_trusted("webby").is_none());
    assert!(web.page("webby").is_none(), "撤销信任后不得再打开插件网页");
    let scope = PluginScope::plugin("webby");
    let result = web.fetch(&scope, &fetch_request("http://127.0.0.1:9/"));
    assert_eq!(result.error.as_deref(), Some("插件未信任或未加载"));
    assert!(proxy.allowlist("webby").manifest.is_empty(), "撤销信任后 manifest 白名单不可读");
}

/// manifest 声明 `web.external` 时：即使包里没有 `web/index.html`，也算有网页入口，
/// 且入口就是这个网址；包内 HTML 不参与。
#[test]
fn 外部网页入口不依赖包内页面() {
    let _guard = ENV_LOCK.lock().unwrap();
    let root = unique_home("lifeboard_web_external");
    let plugins_root = root.join(".lifeboard").join("js-plugins");
    let _archive = write_external_archive(&plugins_root, "folia", "http://127.0.0.1:3000/");

    let (registry, repo) = test_registry(&root);
    assert_eq!(repo.pending().len(), 1, "包应先进入待信任列表");
    assert!(repo.trust("folia", &[]));

    let web = DesktopWeb::new(registry.clone());
    let page = web.page("folia").expect("声明了外部入口就算有网页");
    assert_eq!(page.external.as_deref(), Some("http://127.0.0.1:3000/"));
    assert!(page.entry.is_empty(), "外部入口不看包内页面：{}", page.entry);
    assert!(page.html.is_empty());

    // 撤销信任后与包内页面同一条规则：一律不可打开
    assert!(repo.revoke_trust("folia"));
    assert!(web.page("folia").is_none());
}

/// 同一插件的后续请求要自动带 Cookie；清除后旧登录态不得保留。
#[test]
fn 插件网络请求保留cookie会话并在清除后失忆() {
    let _guard = ENV_LOCK.lock().unwrap();
    let root = unique_home("lifeboard_cookie");
    let plugins_root = root.join(".lifeboard").join("js-plugins");
    let _archive = write_web_archive(&plugins_root, "cookie", &["127.0.0.1"]);

    let (registry, repo) = test_registry(&root);
    assert_eq!(repo.pending().len(), 1, "包应先进入待信任列表");
    assert!(repo.trust("cookie", &[]));

    let (port, received) = serve_cookie_echo(3);
    let web = DesktopWeb::new(registry.clone());
    let request = fetch_request(&format!("http://127.0.0.1:{port}/"));

    let scope = PluginScope::plugin("cookie");
    assert!(web.fetch(&scope, &request).ok);
    let first = received.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(first, None, "首个请求不应带 Cookie");
    assert!(web.fetch(&scope, &request).ok);
    let second = received.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(second.as_deref(), Some("sid=abc"), "同插件的第二次请求应带上 Cookie");
    registry.cookies().clear("cookie");
    assert!(web.fetch(&scope, &request).ok);
    let third = received.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(third, None, "clear 后旧 Cookie 不得保留");
}
