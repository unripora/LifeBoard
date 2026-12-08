//! 沉浸页皮肤（skin）授权记录（M5）。
//!
//! 授权绑定 **插件 + 包内容摘要 + skin 声明摘要 + 具体 origin**：
//! 任一字段变化都必须重新确认，不能只按插件记一个布尔值。
//! 记录写在宿主设置里，与桌面壳共享同一份存储：
//!
//! ```text
//! surface.skin.auth.<pluginId>
//!   -> [{"packageFingerprint":"…","skinDeclarationDigest":"…","origin":"…"}]
//! ```
//!
//! 同一个插件可以分别记忆多个已确认的具体地址；`grant` 前由调用方复核信任，
//! 真正的注入门仍会在 `surface.skin.set` 里重查一次（摘要/授权/包仍在）。

use crate::bridge::BridgeError;
use crate::platform::SettingsStore;
use crate::services::plugin_page::PageResolution;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// 授权记录的设置键前缀；与桌面壳读取的键保持一致。
pub const AUTH_KEY_PREFIX: &str = "surface.skin.auth.";

/// 一条已确认的授权记录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkinAuthRecord {
    pub package_fingerprint: String,
    pub skin_declaration_digest: String,
    pub origin: String,
}

/// 某插件在设置里的授权键。
pub fn auth_key(plugin_id: &str) -> String {
    format!("{AUTH_KEY_PREFIX}{plugin_id}")
}

/// 读取全部授权记录；键不存在或内容损坏都按「没有授权」处理。
pub fn read_records(
    settings: Option<&dyn SettingsStore>,
    plugin_id: &str,
) -> Vec<SkinAuthRecord> {
    let Some(settings) = settings else {
        return Vec::new();
    };
    let key = auth_key(plugin_id);
    if !settings.contains(&key) {
        return Vec::new();
    }
    serde_json::from_str(&settings.get(&key)).unwrap_or_default()
}

fn write_records(
    settings: Option<&dyn SettingsStore>,
    plugin_id: &str,
    records: &[SkinAuthRecord],
) -> Result<(), BridgeError> {
    let settings = settings
        .ok_or_else(|| BridgeError::new("SKIN_SETTINGS", "设置存储未装配"))?;
    let raw = serde_json::to_string(records)
        .map_err(|error| BridgeError::new("SKIN_SETTINGS", error.to_string()))?;
    settings.put(&auth_key(plugin_id), &raw);
    Ok(())
}

/// 快照与授权记录是否逐字段匹配。
pub fn matches(settings: Option<&dyn SettingsStore>, resolution: &PageResolution) -> bool {
    let (Some(fingerprint), Some(digest)) = (
        resolution.package_fingerprint.as_deref(),
        resolution.skin_declaration_digest.as_deref(),
    ) else {
        return false;
    };
    read_records(settings, &resolution.plugin_id)
        .iter()
        .any(|item| {
            item.package_fingerprint == fingerprint
                && item.skin_declaration_digest == digest
                && item.origin == resolution.origin
        })
}

/// `surface.skin.auth.status`：返回该插件的全部记录，并给出当前快照是否已授权。
///
/// `resolution_requested` 为真但快照已失效时按未授权处理，让前端重新解析，
/// 不能因为「历史上有过授权」就跳过确认。
pub fn status(
    settings: Option<&dyn SettingsStore>,
    plugin_id: &str,
    resolution: Option<&PageResolution>,
    resolution_requested: bool,
) -> Value {
    let records = read_records(settings, plugin_id);
    let granted = if resolution_requested {
        resolution
            .map(|item| matches(settings, item))
            .unwrap_or(false)
    } else {
        !records.is_empty()
    };
    json!({
        "pluginId": plugin_id,
        "granted": granted,
        "origin": resolution.map(|item| item.origin.clone()),
        "records": records,
    })
}

/// `surface.skin.auth.list`。
pub fn list(settings: Option<&dyn SettingsStore>, plugin_id: &str) -> Value {
    json!({
        "pluginId": plugin_id,
        "records": read_records(settings, plugin_id),
    })
}

/// `surface.skin.auth.grant`：写入一条与快照完全匹配的授权。
///
/// `trusted` 由调用方按宿主扫描结果传入；未受信任的插件不能获得授权。
pub fn grant(
    settings: Option<&dyn SettingsStore>,
    trusted: bool,
    resolution: &PageResolution,
) -> Result<Value, BridgeError> {
    if !trusted {
        return Err(BridgeError::new("SKIN_NOT_TRUSTED", "插件已不再受信任"));
    }
    let (Some(fingerprint), Some(digest)) = (
        resolution.package_fingerprint.clone(),
        resolution.skin_declaration_digest.clone(),
    ) else {
        return Err(BridgeError::new(
            "SKIN_NO_SKIN",
            "该页面没有可授权的皮肤声明",
        ));
    };
    if resolution.origin.trim().is_empty() {
        return Err(BridgeError::new("SKIN_BAD_ORIGIN", "页面没有可授权的来源"));
    }
    let record = SkinAuthRecord {
        package_fingerprint: fingerprint,
        skin_declaration_digest: digest,
        origin: resolution.origin.clone(),
    };
    let mut records = read_records(settings, &resolution.plugin_id);
    if !records.contains(&record) {
        records.push(record);
        write_records(settings, &resolution.plugin_id, &records)?;
    }
    Ok(json!({
        "granted": true,
        "pluginId": resolution.plugin_id,
        "origin": resolution.origin,
    }))
}

/// `surface.skin.auth.revoke`：撤销某插件全部授权，或只撤销指定 origin。
///
/// 调用方（桥层）负责同时让该插件的解析快照与原生会话失效。
pub fn revoke(
    settings: Option<&dyn SettingsStore>,
    plugin_id: &str,
    origin: Option<&str>,
) -> Result<Value, BridgeError> {
    let mut records = read_records(settings, plugin_id);
    let before = records.len();
    match origin.map(str::trim).filter(|item| !item.is_empty()) {
        Some(origin) => records.retain(|item| item.origin != origin),
        None => records.clear(),
    }
    write_records(settings, plugin_id, &records)?;
    Ok(json!({
        "pluginId": plugin_id,
        "revoked": before.saturating_sub(records.len()),
        "remaining": records.len(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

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

    fn resolution(origin: &str, digest: &str, fingerprint: &str) -> PageResolution {
        PageResolution {
            resolution_id: "page-test".to_string(),
            plugin_id: "com.demo".to_string(),
            instance_id: String::new(),
            url: format!("{origin}/books"),
            origin: origin.to_string(),
            package_fingerprint: Some(fingerprint.to_string()),
            skin_declaration_digest: Some(digest.to_string()),
        }
    }

    #[test]
    fn 授权绑定具体来源且逐字段匹配() {
        let settings = MemorySettings::default();
        let target = resolution("http://127.0.0.1:17402", "d1", "f1");
        assert!(!matches(Some(&settings), &target), "未授权时不能放行");

        let granted = grant(Some(&settings), true, &target).unwrap();
        assert_eq!(granted["granted"], true);
        assert!(matches(Some(&settings), &target));

        // 同一地址重复授权不产生重复记录
        grant(Some(&settings), true, &target).unwrap();
        assert_eq!(read_records(Some(&settings), "com.demo").len(), 1);

        // 地址变化、声明摘要变化、包变化都要重新确认
        assert!(!matches(
            Some(&settings),
            &resolution("http://127.0.0.1:17403", "d1", "f1")
        ));
        assert!(!matches(
            Some(&settings),
            &resolution("http://127.0.0.1:17402", "d2", "f1")
        ));
        assert!(!matches(
            Some(&settings),
            &resolution("http://127.0.0.1:17402", "d1", "f2")
        ));
    }

    #[test]
    fn 未受信任或无皮肤时拒绝授权() {
        let settings = MemorySettings::default();
        let target = resolution("http://127.0.0.1:17402", "d1", "f1");
        assert!(grant(Some(&settings), false, &target).is_err());

        let mut no_skin = target.clone();
        no_skin.skin_declaration_digest = None;
        assert!(grant(Some(&settings), true, &no_skin).is_err());
        assert!(read_records(Some(&settings), "com.demo").is_empty());
    }

    #[test]
    fn 撤销全部或单个来源() {
        let settings = MemorySettings::default();
        let a = resolution("http://127.0.0.1:17402", "d1", "f1");
        let b = resolution("http://127.0.0.1:17403", "d1", "f1");
        grant(Some(&settings), true, &a).unwrap();
        grant(Some(&settings), true, &b).unwrap();
        assert_eq!(read_records(Some(&settings), "com.demo").len(), 2);

        let one = revoke(Some(&settings), "com.demo", Some("http://127.0.0.1:17402")).unwrap();
        assert_eq!(one["revoked"], 1);
        assert!(!matches(Some(&settings), &a));
        assert!(matches(Some(&settings), &b));

        let all = revoke(Some(&settings), "com.demo", None).unwrap();
        assert_eq!(all["revoked"], 1);
        assert!(read_records(Some(&settings), "com.demo").is_empty());
    }

    #[test]
    fn 损坏记录按未授权处理() {
        let settings = MemorySettings::default();
        settings.put(&auth_key("com.demo"), "not-json");
        let target = resolution("http://127.0.0.1:17402", "d1", "f1");
        assert!(!matches(Some(&settings), &target));
        assert_eq!(
            status(Some(&settings), "com.demo", Some(&target), true)["granted"],
            false
        );
    }
}
