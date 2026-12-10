//! 桌面端插件包同步：清单聚合 + 包体内容寻址搬运。
//!
//! 纯协议逻辑（清单合并、下载选择）在 `lifeboard_core::services::sync::packages`；
//! 这里只做文件系统与传输的接线。**不写信任记录**：落地后的包留在待信任列表，
//! 由用户在本机确认后才允许执行。

use lifeboard_core::plugins::package;
use lifeboard_core::services::sync::{
    choose_downloads, decode_index, encode_index, join_url, local_keys, merge_indexes,
    PackageEntry, PackageIndex, MAX_PACKAGE_BYTES,
};
use lifeboard_core::services::sync::SyncTransport;
use serde::Deserialize;
use std::path::Path;

#[derive(Debug, Clone, Default)]
pub struct PackageSyncStats {
    pub uploaded: usize,
    pub downloaded: usize,
}

#[derive(Deserialize)]
struct DeviceList {
    #[serde(default)]
    devices: Vec<String>,
}

/// 跑一次插件包同步。`plugin_packages` 范围由调用方判断后再进来。
pub fn sync_packages(
    transport: &dyn SyncTransport,
    root: &str,
    device_id: &str,
    plugins_root: &Path,
) -> Result<PackageSyncStats, String> {
    let base = join_url(root, "packages");
    transport.ensure_dir(&base).map_err(|e| e.to_string())?;

    let local = local_entries(plugins_root);
    // 每台设备一份清单：最后写覆盖，不存在多设备并发合并问题
    let own_url = join_url(&base, &format!("{device_id}.json"));
    let payload = encode_index(&local).map_err(|e| e.to_string())?;
    transport
        .put(&own_url, &payload, None)
        .map_err(|e| e.to_string())?;

    let mut indexes = vec![PackageIndex {
        packages: local.clone(),
    }];
    for other in other_devices(transport, root, device_id) {
        let url = join_url(&base, &format!("{other}.json"));
        if let Some(object) = transport.get(&url).map_err(|e| e.to_string())? {
            indexes.push(decode_index(&object.bytes));
        }
    }
    let merged = merge_indexes(indexes);

    // 上传本机手上有的包体；内容寻址，重复写幂等
    let mut uploaded = 0;
    for entry in &merged {
        if entry.size > MAX_PACKAGE_BYTES {
            continue;
        }
        let Some(bytes) = read_local(plugins_root, &entry.plugin_id) else {
            continue;
        };
        if bytes.len() as u64 != entry.size {
            continue;
        }
        transport
            .put(&package_url(&base, entry), &bytes, None)
            .map_err(|e| e.to_string())?;
        uploaded += 1;
    }

    // 下载本机缺的包；只落盘，不信任、不覆盖已有版本
    let have = local_keys(&local);
    let mut downloaded = 0;
    for entry in choose_downloads(&merged, &have) {
        let Some(object) = transport
            .get(&package_url(&base, entry))
            .map_err(|e| e.to_string())?
        else {
            continue;
        };
        if object.bytes.len() as u64 != entry.size {
            continue;
        }
        if accept_local(plugins_root, entry, &object.bytes) {
            downloaded += 1;
        }
    }

    Ok(PackageSyncStats {
        uploaded,
        downloaded,
    })
}

fn package_url(base: &str, entry: &PackageEntry) -> String {
    join_url(
        base,
        &format!("{}/{}.jsplugin", entry.plugin_id, entry.content_hash),
    )
}

fn local_entries(plugins_root: &Path) -> Vec<PackageEntry> {
    let Ok(dir) = std::fs::read_dir(plugins_root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in dir.flatten() {
        let path = item.path();
        if path.extension().and_then(|value| value.to_str()) != Some("jsplugin") {
            continue;
        }
        let Ok(meta) = item.metadata() else { continue };
        let Ok(pkg) = package::load(&path) else { continue };
        if meta.len() > MAX_PACKAGE_BYTES {
            continue;
        }
        let updated_at = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as i64)
            .unwrap_or(0);
        out.push(PackageEntry {
            plugin_id: pkg.manifest.id,
            version_code: pkg.manifest.version_code,
            content_hash: pkg.content_hash,
            size: meta.len(),
            updated_at,
        });
    }
    out
}

fn read_local(plugins_root: &Path, plugin_id: &str) -> Option<Vec<u8>> {
    if !crate::platform::files::is_safe_plugin_id(plugin_id) {
        return None;
    }
    std::fs::read(plugins_root.join(format!("{plugin_id}.jsplugin"))).ok()
}

/// 落地为待信任包：不覆盖本机已有文件，且要求包内 manifest id 与清单一致。
fn accept_local(plugins_root: &Path, entry: &PackageEntry, bytes: &[u8]) -> bool {
    if !crate::platform::files::is_safe_plugin_id(&entry.plugin_id) {
        return false;
    }
    let target = plugins_root.join(format!("{}.jsplugin", entry.plugin_id));
    if target.exists() {
        return false;
    }
    if std::fs::write(&target, bytes).is_err() {
        return false;
    }
    match package::load(&target) {
        Ok(pkg) if pkg.manifest.id == entry.plugin_id => true,
        _ => {
            let _ = std::fs::remove_file(&target);
            false
        }
    }
}

fn other_devices(transport: &dyn SyncTransport, root: &str, device_id: &str) -> Vec<String> {
    let url = join_url(root, "devices.json");
    let Ok(Some(object)) = transport.get(&url) else {
        return Vec::new();
    };
    let Ok(list) = serde_json::from_slice::<DeviceList>(&object.bytes) else {
        return Vec::new();
    };
    list.devices
        .into_iter()
        .filter(|id| id != device_id)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    /// 内存传输：够验证「清单往返 + 只下载缺的」这条主链路。
    struct MemoryTransport {
        objects: Mutex<HashMap<String, Vec<u8>>>,
    }

    impl MemoryTransport {
        fn new() -> Self {
            Self {
                objects: Mutex::new(HashMap::new()),
            }
        }
    }

    impl SyncTransport for MemoryTransport {
        fn ensure_dir(&self, _: &str) -> Result<(), lifeboard_core::services::sync::TransportError> {
            Ok(())
        }

        fn get(
            &self,
            url: &str,
        ) -> Result<
            Option<lifeboard_core::services::sync::RemoteObject>,
            lifeboard_core::services::sync::TransportError,
        > {
            Ok(self
                .objects
                .lock()
                .unwrap()
                .get(url)
                .map(|bytes| lifeboard_core::services::sync::RemoteObject {
                    bytes: bytes.clone(),
                    etag: None,
                }))
        }

        fn put(
            &self,
            url: &str,
            body: &[u8],
            _: Option<&str>,
        ) -> Result<Option<String>, lifeboard_core::services::sync::TransportError> {
            self.objects
                .lock()
                .unwrap()
                .insert(url.to_string(), body.to_vec());
            Ok(None)
        }
    }

    #[test]
    fn 空目录同步只登记本机清单() {
        let dir = std::env::temp_dir().join(format!("lb-pkg-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let transport = MemoryTransport::new();
        let stats = sync_packages(&transport, "https://relay.test/root", "dev-a", &dir).unwrap();
        assert_eq!(stats.uploaded, 0);
        assert_eq!(stats.downloaded, 0);
        assert!(transport
            .objects
            .lock()
            .unwrap()
            .contains_key("https://relay.test/root/packages/dev-a.json"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
