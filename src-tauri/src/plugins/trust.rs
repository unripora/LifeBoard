//! 插件信任存储与判定（对齐 Kotlin `PluginTrustStore` / `PluginTrust`）。
//!
//! 键与编码逐字沿用 Kotlin：集合用 `\n` 分隔并排序，身份键是
//! `packageName|signature1,signature2`。Rust 的 [`SettingsStore`] 只有字符串，
//! 版本号以十进制字符串存取。

use lifeboard_core::platform::SettingsStore;
use std::collections::{BTreeMap, BTreeSet, HashSet};

const KEY_TRUSTED: &str = "plugin_trust.trusted_identities";
const KEY_INSTALLED: &str = "plugin_trust.installed";
const VERSION_PREFIX: &str = "plugin_trust.version_";
const SIGNATURE_PREFIX: &str = "plugin_trust.signature_";
const SEPARATOR: &str = "\n";

/// 已安装版本记录。
#[derive(Debug, Clone, Default)]
pub struct InstalledVersion {
    pub version_code: i64,
    pub signature_hashes: BTreeSet<String>,
}

/// 读出的信任状态。
#[derive(Debug, Clone, Default)]
pub struct TrustState {
    pub trusted_keys: HashSet<String>,
    pub installed_versions: BTreeMap<String, InstalledVersion>,
}

/// 一个待判定包的身份信息。
#[derive(Debug, Clone)]
pub struct PackageInfo {
    pub package_name: String,
    pub version_code: i64,
    pub version_name: String,
    pub signature_hashes: Vec<String>,
    pub signed: bool,
    pub content_addressed: bool,
}

impl PackageInfo {
    /// 与 Kotlin `PluginIdentity.key` 同一格式。
    pub fn identity_key(&self) -> String {
        let mut hashes = self.signature_hashes.clone();
        hashes.sort();
        format!("{}|{}", self.package_name, hashes.join(","))
    }
}

/// 判定结论。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrustVerdict {
    Trusted,
    Unsigned,
    Untrusted,
    Rejected(String),
}

/// 用户信任状态。
pub struct PluginTrustStore {
    settings: std::sync::Arc<dyn SettingsStore>,
}

impl PluginTrustStore {
    pub fn new(settings: std::sync::Arc<dyn SettingsStore>) -> Self {
        Self { settings }
    }

    pub fn load(&self) -> TrustState {
        let trusted_keys = decode_set(&self.settings.get(KEY_TRUSTED))
            .into_iter()
            .collect();
        let mut installed_versions = BTreeMap::new();
        for package_name in decode_set(&self.settings.get(KEY_INSTALLED)) {
            let version_key = format!("{VERSION_PREFIX}{package_name}");
            if !self.settings.contains(&version_key) {
                continue;
            }
            let version_code = self.settings.get(&version_key).parse::<i64>().unwrap_or(0);
            let signature_hashes = decode_set(
                &self
                    .settings
                    .get(&format!("{SIGNATURE_PREFIX}{package_name}")),
            )
            .into_iter()
            .collect();
            installed_versions.insert(
                package_name,
                InstalledVersion {
                    version_code,
                    signature_hashes,
                },
            );
        }
        TrustState {
            trusted_keys,
            installed_versions,
        }
    }

    pub fn trust(&self, info: &PackageInfo) {
        let mut current: BTreeSet<String> = decode_set(&self.settings.get(KEY_TRUSTED))
            .into_iter()
            .collect();
        current.insert(info.identity_key());
        self.settings
            .put(KEY_TRUSTED, &encode_set(current.iter()));
    }

    /// 撤销某包名下的全部信任（含历史签名）。
    pub fn revoke_package(&self, package_name: &str) {
        let prefix = format!("{package_name}|");
        let current: BTreeSet<String> = decode_set(&self.settings.get(KEY_TRUSTED))
            .into_iter()
            .filter(|key| !key.starts_with(&prefix))
            .collect();
        self.settings
            .put(KEY_TRUSTED, &encode_set(current.iter()));
    }

    pub fn record_installed(&self, info: &PackageInfo) {
        self.settings
            .put(&format!("{VERSION_PREFIX}{}", info.package_name), &info.version_code.to_string());
        let mut hashes = info.signature_hashes.clone();
        hashes.sort();
        self.settings.put(
            &format!("{SIGNATURE_PREFIX}{}", info.package_name),
            &encode_set(hashes.iter()),
        );
        let mut installed: BTreeSet<String> = decode_set(&self.settings.get(KEY_INSTALLED))
            .into_iter()
            .collect();
        installed.insert(info.package_name.clone());
        self.settings
            .put(KEY_INSTALLED, &encode_set(installed.iter()));
    }

    pub fn forget_installed(&self, package_name: &str) {
        self.settings
            .put(&format!("{VERSION_PREFIX}{package_name}"), "");
        self.settings
            .put(&format!("{SIGNATURE_PREFIX}{package_name}"), "");
        let installed: BTreeSet<String> = decode_set(&self.settings.get(KEY_INSTALLED))
            .into_iter()
            .filter(|name| name != package_name)
            .collect();
        self.settings
            .put(KEY_INSTALLED, &encode_set(installed.iter()));
    }
}

/// 判定一个包能否被加载；顺序与 Kotlin 一致。
pub fn evaluate(info: &PackageInfo, state: &TrustState) -> TrustVerdict {
    if !info.signed {
        return TrustVerdict::Unsigned;
    }
    if let Some(installed) = state.installed_versions.get(&info.package_name) {
        let incoming: BTreeSet<String> = info.signature_hashes.iter().cloned().collect();
        if installed.signature_hashes != incoming {
            // JS 插件的签名是内容哈希，内容一改就变；退化成「需重新确认」
            return if info.content_addressed {
                TrustVerdict::Untrusted
            } else {
                TrustVerdict::Rejected("签名与已安装版本不一致，可能是被替换过的包".to_string())
            };
        }
        if info.version_code < installed.version_code {
            return TrustVerdict::Rejected(format!(
                "版本号 {} 低于已安装的 {}，拒绝降级安装",
                info.version_code, installed.version_code
            ));
        }
    }
    if state.trusted_keys.contains(&info.identity_key()) {
        TrustVerdict::Trusted
    } else {
        TrustVerdict::Untrusted
    }
}

fn decode_set(raw: &str) -> BTreeSet<String> {
    if raw.is_empty() {
        return BTreeSet::new();
    }
    raw.split(SEPARATOR)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect()
}

fn encode_set<'a>(values: impl Iterator<Item = &'a String>) -> String {
    let mut list: Vec<&str> = values.map(String::as_str).filter(|v| !v.is_empty()).collect();
    list.sort();
    list.join(SEPARATOR)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(name: &str, version: i64, hash: &str, signed: bool) -> PackageInfo {
        PackageInfo {
            package_name: name.to_string(),
            version_code: version,
            version_name: version.to_string(),
            signature_hashes: vec![hash.to_string()],
            signed,
            content_addressed: true,
        }
    }

    #[test]
    fn 未签名包直接判为未签名() {
        let verdict = evaluate(&info("dsh", 1, "", false), &TrustState::default());
        assert_eq!(verdict, TrustVerdict::Unsigned);
    }

    #[test]
    fn 没有信任记录时判为未信任() {
        let verdict = evaluate(&info("dsh", 1, "AAA", true), &TrustState::default());
        assert_eq!(verdict, TrustVerdict::Untrusted);
    }

    #[test]
    fn 信任后同一身份通过而内容变更需重新确认() {
        let mut state = TrustState::default();
        let original = info("dsh", 1, "AAA", true);
        state.trusted_keys.insert(original.identity_key());
        assert_eq!(evaluate(&original, &state), TrustVerdict::Trusted);

        let mut installed = InstalledVersion {
            version_code: 1,
            signature_hashes: BTreeSet::new(),
        };
        installed.signature_hashes.insert("AAA".to_string());
        state.installed_versions.insert("dsh".to_string(), installed);
        assert_eq!(
            evaluate(&info("dsh", 1, "BBB", true), &state),
            TrustVerdict::Untrusted
        );
    }

    #[test]
    fn 版本倒退被拒绝() {
        let mut state = TrustState::default();
        let mut installed = InstalledVersion {
            version_code: 5,
            signature_hashes: BTreeSet::new(),
        };
        installed.signature_hashes.insert("AAA".to_string());
        state.installed_versions.insert("dsh".to_string(), installed);
        match evaluate(&info("dsh", 4, "AAA", true), &state) {
            TrustVerdict::Rejected(_) => {}
            other => panic!("应拒绝降级，实际：{other:?}"),
        }
    }
}
