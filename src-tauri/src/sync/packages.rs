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
        let Some(bytes) = read_local(plugins_root, &entry.plugin_id) else {
            continue;
        };
        if !matches(entry, &bytes) {
            continue;
        }
        transport
            .ensure_dir(&join_url(&base, &entry.plugin_id))
            .map_err(|e| e.to_string())?;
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

/// 对实际传输字节复核同一份规范化内容摘要，不能仅靠 ZIP 长度判断身份。
fn matches(entry: &PackageEntry, bytes: &[u8]) -> bool {
    use std::collections::BTreeMap;
    use std::io::{Cursor, Read};

    if !crate::platform::files::is_safe_plugin_id(&entry.plugin_id)
        || entry.content_hash.len() != 64
        || !entry.content_hash.bytes().all(|byte| byte.is_ascii_hexdigit())
        || bytes.len() as u64 != entry.size
        || entry.size > MAX_PACKAGE_BYTES
    {
        return false;
    }
    let Ok(mut archive) = zip::ZipArchive::new(Cursor::new(bytes)) else {
        return false;
    };
    if archive.len() > crate::platform::files::MAX_ENTRIES {
        return false;
    }
    let mut files = BTreeMap::new();
    let mut total = 0u64;
    for index in 0..archive.len() {
        let Ok(item) = archive.by_index(index) else { return false };
        let name = item.name().to_string();
        if item.is_dir() || !package::is_safe_entry_name(&name) || !package::is_packaged_entry(&name) {
            continue;
        }
        let remaining = crate::platform::files::MAX_UNCOMPRESSED_BYTES - total;
        let mut content = Vec::new();
        if item.take(remaining + 1).read_to_end(&mut content).is_err() {
            return false;
        }
        total += content.len() as u64;
        if total > crate::platform::files::MAX_UNCOMPRESSED_BYTES
            || files.insert(name, content).is_some()
        {
            return false;
        }
    }
    let Some(manifest) = files.get("manifest.json")
        .and_then(|text| std::str::from_utf8(text).ok())
        .and_then(|text| package::PluginManifest::parse(text).ok())
    else {
        return false;
    };
    manifest.id == entry.plugin_id
        && manifest.version_code == entry.version_code
        && package::content_hash(&files).eq_ignore_ascii_case(&entry.content_hash)
}

/// 落地为待信任包：验证通过才创建正式文件，不覆盖本机已有文件。
fn accept_local(plugins_root: &Path, entry: &PackageEntry, bytes: &[u8]) -> bool {
    use std::io::Write;

    if !matches(entry, bytes) {
        return false;
    }
    let target = plugins_root.join(format!("{}.jsplugin", entry.plugin_id));
    let Ok(mut file) = std::fs::OpenOptions::new().write(true).create_new(true).open(&target) else {
        return false;
    };
    if file.write_all(bytes).is_err() {
        drop(file);
        let _ = std::fs::remove_file(&target);
        return false;
    }
    true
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
#[path = "packages_tests.rs"]
mod tests;
