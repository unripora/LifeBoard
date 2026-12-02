//! 插件仓库黄金用例（阶段 C1）。
//!
//! 用临时 HOME + 真实 ZIP 包夹具，验证安装/信任/撤销/卸载与摘要字段；
//! 若仓库自带真实插件包，再做一次「扫描 + 信任」回归（不执行 JS）。

use super::repository::PluginRepository;
use super::PluginRegistry;
use lifeboard_core::platform::plugin::{PluginHost, PluginInstallResult};
use lifeboard_core::platform::{SecretCodec, SettingsStore};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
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

#[test]
fn 安装到卸载全流程与摘要字段对齐() {
    let _guard = ENV_LOCK.lock().unwrap();
    let root = unique_home("lifeboard_parity");
    let plugins_root = root.join(".lifeboard").join("js-plugins");
    let archive = write_archive(&plugins_root, "demo", "1.2.0", 12);

    let db = Arc::new(lifeboard_core::db::Db::open(root.join("lifeboard.db")).unwrap());
    let settings: Arc<dyn SettingsStore> = Arc::new(MemorySettings::default());
    let registry = PluginRegistry::new(db, settings, Arc::new(PlainCodec));
    let repo = PluginRepository::new(registry);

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

    let db = Arc::new(lifeboard_core::db::Db::open(root.join("lifeboard.db")).unwrap());
    let settings: Arc<dyn SettingsStore> = Arc::new(MemorySettings::default());
    let registry = PluginRegistry::new(db, settings, Arc::new(PlainCodec));
    let repo = PluginRepository::new(registry);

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

    let db = Arc::new(lifeboard_core::db::Db::open(root.join("lifeboard.db")).unwrap());
    let settings: Arc<dyn SettingsStore> = Arc::new(MemorySettings::default());
    let registry = PluginRegistry::new(db, settings, Arc::new(PlainCodec));
    let repo = PluginRepository::new(registry);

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

    let db = Arc::new(lifeboard_core::db::Db::open(root.join("lifeboard.db")).unwrap());
    let settings: Arc<dyn SettingsStore> = Arc::new(MemorySettings::default());
    let registry = PluginRegistry::new(db, settings, Arc::new(PlainCodec));
    let repo = PluginRepository::new(registry);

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
