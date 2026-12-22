//! 插件包同步：只搬包体与清单，**不搬信任状态**。
//!
//! ## 为什么单独一条通道
//!
//! 插件包是二进制文件（`.jsplugin`），塞进 gzip 快照会让每次同步都重传几十 MB。
//! 这里按内容寻址单独存放：包体路径由内容哈希决定，相同内容天然幂等，不需要条件写。
//!
//! ## 远端布局
//!
//! ```text
//! {root}/packages/{deviceId}.json                 本机已安装包清单（每设备一份，无并发写冲突）
//! {root}/packages/{pluginId}/{contentHash}.jsplugin   包体，内容寻址
//! ```
//!
//! ## 信任边界
//!
//! 下载只负责把包落到插件目录，**不写入信任记录**。落地后的包会出现在「待信任」列表，
//! 由用户在本机确认后才允许执行。跨设备的信任不传播。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// 单包上限 2MB。
///
/// 解压后的硬上限是 16MB（`PluginFileSystem.MAX_UNCOMPRESSED_BYTES`）；
/// 同步通道更保守，避免一次自动同步被几个大包拖住。
pub const MAX_PACKAGE_BYTES: u64 = 2 * 1024 * 1024;

/// 一台设备对某个插件包的声明。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageEntry {
    #[serde(alias = "plugin_id")]
    pub plugin_id: String,
    #[serde(alias = "version_code")]
    pub version_code: i64,
    /// 包内容 SHA-256（大写十六进制），与 manifest 的 `declaredHash` 同口径
    #[serde(alias = "content_hash")]
    pub content_hash: String,
    pub size: u64,
    #[serde(default, alias = "updated_at")]
    pub updated_at: i64,
    /// manifest.json 原始字节 SHA-256（小写）；旧清单缺省为 None。
    #[serde(default, alias = "manifest_digest", skip_serializing_if = "Option::is_none")]
    pub manifest_digest: Option<String>,
}

impl PackageEntry {
    /// 只同步格式完整、大小在限内的条目；超限或字段缺失一律跳过。
    pub fn is_syncable(&self) -> bool {
        self.size > 0
            && self.size <= MAX_PACKAGE_BYTES
            && !self.plugin_id.trim().is_empty()
            && !self.content_hash.trim().is_empty()
    }
}

/// 单设备的包清单文件。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PackageIndex {
    #[serde(default)]
    pub packages: Vec<PackageEntry>,
}

/// 聚合多份清单：同一插件取版本号最高的那条。
///
/// 版本号相同按更新时间，再相同按内容哈希字典序，保证多设备结果一致（不依赖遍历顺序）。
pub fn merge_indexes(indexes: impl IntoIterator<Item = PackageIndex>) -> Vec<PackageEntry> {
    let mut best: HashMap<String, PackageEntry> = HashMap::new();
    for index in indexes {
        for entry in index.packages {
            if !entry.is_syncable() {
                continue;
            }
            let replace = match best.get(&entry.plugin_id) {
                None => true,
                Some(current) => is_newer(&entry, current),
            };
            if replace {
                best.insert(entry.plugin_id.clone(), entry);
            }
        }
    }
    let mut merged: Vec<PackageEntry> = best.into_values().collect();
    merged.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id));
    merged
}

fn is_newer(candidate: &PackageEntry, current: &PackageEntry) -> bool {
    (
        candidate.version_code,
        candidate.updated_at,
        &candidate.content_hash,
        &candidate.manifest_digest,
    ) > (
        current.version_code,
        current.updated_at,
        &current.content_hash,
        &current.manifest_digest,
    )
}

/// 需要下载的包：本机没有同插件同内容哈希的包体。
///
/// 内容寻址下「同一插件换版本」也算需要下载（哈希不同）；是否覆盖本机已装版本
/// 由宿主决定，这里只负责给出「本机缺什么」。
pub fn choose_downloads<'a>(
    merged: &'a [PackageEntry],
    local: &HashSet<(String, String)>,
) -> Vec<&'a PackageEntry> {
    merged
        .iter()
        .filter(|entry| {
            !local.contains(&(entry.plugin_id.clone(), entry.content_hash.clone()))
        })
        .collect()
}

/// 本机已装包的去重键集合，喂给 [`choose_downloads`]。
pub fn local_keys(entries: &[PackageEntry]) -> HashSet<(String, String)> {
    entries
        .iter()
        .map(|entry| (entry.plugin_id.clone(), entry.content_hash.clone()))
        .collect()
}

/// 把本机清单序列化成远端文件内容。
pub fn encode_index(entries: &[PackageEntry]) -> Result<Vec<u8>, serde_json::Error> {
    serde_json::to_vec(&PackageIndex {
        packages: entries.to_vec(),
    })
}

/// 解析远端清单；损坏时当作空清单，不影响主流程。
pub fn decode_index(bytes: &[u8]) -> PackageIndex {
    serde_json::from_slice(bytes).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, version: i64, hash: &str, size: u64) -> PackageEntry {
        PackageEntry {
            plugin_id: id.to_string(),
            version_code: version,
            content_hash: hash.to_string(),
            size,
            updated_at: version,
            manifest_digest: None,
        }
    }

    #[test]
    fn 同一插件取版本号更高的包() {
        let merged = merge_indexes(vec![
            PackageIndex {
                packages: vec![entry("a", 2, "H2", 10)],
            },
            PackageIndex {
                packages: vec![entry("a", 5, "H5", 10)],
            },
        ]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].version_code, 5);
        assert_eq!(merged[0].content_hash, "H5");
    }

    #[test]
    fn 版本相同时按更新时间和哈希确定结果() {
        let mut older = entry("a", 3, "HA", 10);
        older.updated_at = 100;
        let mut newer = entry("a", 3, "HB", 10);
        newer.updated_at = 200;
        let merged = merge_indexes(vec![
            PackageIndex { packages: vec![older] },
            PackageIndex { packages: vec![newer.clone()] },
        ]);
        assert_eq!(merged[0], newer);

        // 完全并列时按哈希字典序取大者，保证两端一致
        let x = entry("b", 1, "AAA", 10);
        let y = entry("b", 1, "BBB", 10);
        let merged = merge_indexes(vec![
            PackageIndex { packages: vec![y.clone()] },
            PackageIndex { packages: vec![x] },
        ]);
        assert_eq!(merged[0], y);
    }

    #[test]
    fn 超限与字段缺失的条目被跳过() {
        let merged = merge_indexes(vec![PackageIndex {
            packages: vec![
                entry("huge", 1, "H", MAX_PACKAGE_BYTES + 1),
                entry("empty-hash", 1, "", 10),
                entry("", 1, "H", 10),
                entry("ok", 1, "H", 10),
            ],
        }]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].plugin_id, "ok");
    }

    #[test]
    fn 只下载本机缺少的内容哈希() {
        let merged = vec![entry("a", 1, "H1", 10), entry("b", 1, "H2", 10)];
        let local = local_keys(&[entry("a", 1, "H1", 10)]);
        let downloads = choose_downloads(&merged, &local);
        assert_eq!(downloads.len(), 1);
        assert_eq!(downloads[0].plugin_id, "b");
    }

    #[test]
    fn 包清单与_android_camel_case互通并兼容旧snake_case() {
        let android = br#"{"packages":[{"pluginId":"com.p","versionCode":3,"contentHash":"ABC","size":12,"updatedAt":100}]}"#;
        let legacy = br#"{"packages":[{"plugin_id":"com.p","version_code":3,"content_hash":"ABC","size":12,"updated_at":100}]}"#;
        let parsed = decode_index(android);
        assert_eq!(parsed.packages.len(), 1);
        assert_eq!(parsed.packages, decode_index(legacy).packages);
        let encoded: serde_json::Value = serde_json::from_slice(&encode_index(&parsed.packages).unwrap()).unwrap();
        assert_eq!(encoded["packages"][0]["pluginId"], "com.p");
        assert_eq!(encoded["packages"][0]["versionCode"], 3);
        assert_eq!(encoded["packages"][0]["contentHash"], "ABC");
        assert_eq!(encoded["packages"][0]["updatedAt"], 100);
        assert!(encoded["packages"][0].get("plugin_id").is_none());
    }

    #[test]
    fn 清单损坏时按空清单处理() {
        assert!(decode_index(b"not json").packages.is_empty());
        let bytes = encode_index(&[entry("a", 1, "H", 10)]).unwrap();
        assert_eq!(decode_index(&bytes).packages.len(), 1);
    }
}
