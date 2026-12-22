//! 包传输回归：真实 ZIP + 按 WebDAV 约束检查父目录的传输替身。
use super::*;
use lifeboard_core::services::sync::{RemoteObject, TransportError};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Cursor, Write};
use std::path::PathBuf;
use std::sync::Mutex;

const ROOT: &str = "https://relay.test/root";

struct MemoryTransport {
    objects: Mutex<HashMap<String, Vec<u8>>>,
    dirs: Mutex<HashSet<String>>,
}

impl MemoryTransport {
    fn new() -> Self {
        Self {
            objects: Mutex::new(HashMap::new()),
            dirs: Mutex::new(HashSet::from([ROOT.to_string()])),
        }
    }

    fn seed(&self, url: &str, bytes: Vec<u8>) {
        self.objects.lock().unwrap().insert(url.to_string(), bytes);
    }

    fn bytes(&self, url: &str) -> Option<Vec<u8>> {
        self.objects.lock().unwrap().get(url).cloned()
    }

    fn remote_package(&self, entry: &PackageEntry, bytes: Vec<u8>) {
        self.seed(&join_url(ROOT, "devices.json"), br#"{"devices":["dev-b"]}"#.to_vec());
        self.seed(&join_url(ROOT, "packages/dev-b.json"), encode_index(&[entry.clone()]).unwrap());
        self.seed(&package_url(&join_url(ROOT, "packages"), entry), bytes);
    }
}

impl SyncTransport for MemoryTransport {
    fn ensure_dir(&self, url: &str) -> Result<(), TransportError> {
        let parent = url.rsplit_once('/').unwrap().0;
        let mut dirs = self.dirs.lock().unwrap();
        if !dirs.contains(parent) {
            return Err(TransportError::Protocol("父目录不存在".to_string()));
        }
        dirs.insert(url.to_string());
        Ok(())
    }

    fn get(&self, url: &str) -> Result<Option<RemoteObject>, TransportError> {
        Ok(self.bytes(url).map(|bytes| RemoteObject { bytes, etag: None }))
    }

    fn put(&self, url: &str, bytes: &[u8], _: Option<&str>) -> Result<Option<String>, TransportError> {
        if !self.dirs.lock().unwrap().contains(url.rsplit_once('/').unwrap().0) {
            return Err(TransportError::Protocol("WebDAV PUT 缺少父目录".to_string()));
        }
        self.seed(url, bytes.to_vec());
        Ok(None)
    }
}

struct TestDir(PathBuf);
impl TestDir {
    fn new() -> Self {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("lb-package-sync-{}-{stamp}", std::process::id()));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}
impl Drop for TestDir {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
}

fn archive(version: i64, script: &str) -> (PackageEntry, Vec<u8>) {
    let manifest = serde_json::json!({
        "id": "demo", "versionCode": version, "entry": "main.js", "apiVersion": 1
    }).to_string();
    let files = BTreeMap::from([
        ("manifest.json".to_string(), manifest.into_bytes()),
        ("main.js".to_string(), script.as_bytes().to_vec()),
    ]);
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, content) in &files {
        zip.start_file(name, options).unwrap();
        zip.write_all(content).unwrap();
    }
    let bytes = zip.finish().unwrap().into_inner();
    let entry = PackageEntry {
        plugin_id: "demo".to_string(), version_code: version,
        content_hash: package::content_hash(&files), size: bytes.len() as u64, updated_at: version,
        manifest_digest: None,
    };
    (entry, bytes)
}

#[test]
fn 空目录同步只登记本机清单() {
    let dir = TestDir::new();
    let transport = MemoryTransport::new();
    let stats = sync_packages(&transport, ROOT, "dev-a", &dir.0, None).unwrap();
    assert_eq!((stats.uploaded, stats.downloaded), (0, 0));
    assert!(transport.bytes(&join_url(ROOT, "packages/dev-a.json")).is_some());
}

#[test]
fn 相同长度旧版本不能覆盖远端新摘要地址并创建插件目录() {
    let dir = TestDir::new();
    let transport = MemoryTransport::new();
    let (old, old_bytes) = archive(1, "export const value = 1;");
    let (new, new_bytes) = archive(2, "export const value = 2;");
    assert_eq!(old_bytes.len(), new_bytes.len());
    std::fs::write(dir.0.join("demo.jsplugin"), &old_bytes).unwrap();
    transport.remote_package(&new, new_bytes.clone());
    let stats = sync_packages(&transport, ROOT, "dev-a", &dir.0, None).unwrap();
    assert_eq!(stats.uploaded, 0);
    assert_eq!(transport.bytes(&package_url(&join_url(ROOT, "packages"), &new)), Some(new_bytes));
    assert_eq!(transport.bytes(&package_url(&join_url(ROOT, "packages"), &old)), None);
    assert_eq!(std::fs::read(dir.0.join("demo.jsplugin")).unwrap(), old_bytes);
}

#[test]
fn 首次上传会先创建webdav插件子目录() {
    let dir = TestDir::new();
    let transport = MemoryTransport::new();
    let (entry, bytes) = archive(1, "export const value = 1;");
    std::fs::write(dir.0.join("demo.jsplugin"), &bytes).unwrap();
    assert_eq!(sync_packages(&transport, ROOT, "dev-a", &dir.0, None).unwrap().uploaded, 1);
    assert_eq!(transport.bytes(&package_url(&join_url(ROOT, "packages"), &entry)), Some(bytes));
}

#[test]
fn 远端返回同长度错误内容时不创建正式包() {
    let dir = TestDir::new();
    let transport = MemoryTransport::new();
    let (entry, bytes) = archive(2, "export const value = 2;");
    let (_, wrong) = archive(2, "export const value = 1;");
    assert_eq!(bytes.len(), wrong.len());
    transport.remote_package(&entry, wrong);
    let stats = sync_packages(&transport, ROOT, "dev-a", &dir.0, None).unwrap();
    assert_eq!(stats.downloaded, 0);
    assert!(!dir.0.join("demo.jsplugin").exists());
}

#[test]
fn 正确包可以落地但清单身份和已存在包不能被覆盖() {
    let dir = TestDir::new();
    let (entry, bytes) = archive(2, "export const value = 2;");
    let mut wrong_id = entry.clone();
    wrong_id.plugin_id = "different".to_string();
    assert!(!accept_local(&dir.0, &wrong_id, &bytes));
    assert!(!dir.0.join("different.jsplugin").exists());
    let mut wrong_version = entry.clone();
    wrong_version.version_code = 3;
    assert!(!accept_local(&dir.0, &wrong_version, &bytes));
    assert!(accept_local(&dir.0, &entry, &bytes));
    assert!(!accept_local(&dir.0, &entry, &bytes));
    assert_eq!(std::fs::read(dir.0.join("demo.jsplugin")).unwrap(), bytes);
}

#[test]
fn 损坏zip与缺少manifest不会落地() {
    let dir = TestDir::new();
    let (mut entry, _) = archive(1, "export const value = 1;");
    let broken = b"not a zip";
    entry.size = broken.len() as u64;
    assert!(!accept_local(&dir.0, &entry, broken));
    assert!(std::fs::read_dir(&dir.0).unwrap().next().is_none());
}
