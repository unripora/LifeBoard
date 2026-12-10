//! 同步配置与本地状态读写。
//!
//! 配置走既有 `SettingsStore` 字符串键；密码用平台 `SecretCodec`（Windows DPAPI）
//! 加密后再 base64 存键，快照与设置里都不会出现明文。

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use lifeboard_core::platform::{SecretCodec, SettingsStore};
use lifeboard_core::services::sync::{decode_snapshot, encode_snapshot, SyncSnapshot};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const KEY_CHANNEL: &str = "sync.channel";
pub const KEY_URL: &str = "sync.webdav.url";
pub const KEY_USER: &str = "sync.webdav.user";
pub const KEY_PASSWORD: &str = "sync.webdav.password";
pub const KEY_CF_ENDPOINT: &str = "sync.cf.endpoint";
pub const KEY_CF_SPACE: &str = "sync.cf.space";
pub const KEY_CF_TOKEN: &str = "sync.cf.token";
pub const KEY_AUTO: &str = "sync.auto";
pub const KEY_INTERVAL: &str = "sync.interval_hours";
pub const KEY_DEVICE_ID: &str = "sync.device_id";
pub const KEY_LAST_AT: &str = "sync.last_at";
pub const KEY_LAST_RESULT: &str = "sync.last_result";
pub const KEY_LAST_STATS: &str = "sync.last_stats";
/// 本机同步范围（逗号分隔），不随快照同步（D5）。
pub const KEY_SCOPES: &str = "sync.scopes";

pub const CHANNEL_WEBDAV: &str = "webdav";
pub const CHANNEL_CLOUDFLARE: &str = "cloudflare";

#[derive(Debug, Clone)]
pub struct SyncConfig {
    pub channel: String,
    pub url: String,
    pub user: String,
    pub cf_endpoint: String,
    pub cf_space: String,
    pub auto: bool,
    pub interval_hours: i64,
}

/// 只认两个通道，非法值回落到 WebDAV，避免旧配置或手误导致同步不可用。
pub fn normalize_channel(raw: &str) -> String {
    if raw == CHANNEL_CLOUDFLARE {
        CHANNEL_CLOUDFLARE.to_string()
    } else {
        CHANNEL_WEBDAV.to_string()
    }
}

pub fn read_config(settings: &dyn SettingsStore) -> SyncConfig {
    SyncConfig {
        channel: normalize_channel(&settings.get(KEY_CHANNEL)),
        url: settings.get(KEY_URL),
        user: settings.get(KEY_USER),
        cf_endpoint: settings.get(KEY_CF_ENDPOINT),
        cf_space: settings.get(KEY_CF_SPACE),
        auto: settings.get(KEY_AUTO) == "true",
        interval_hours: settings
            .get(KEY_INTERVAL)
            .parse()
            .ok()
            .filter(|hours| *hours > 0)
            .unwrap_or(6),
    }
}

pub fn write_config(settings: &dyn SettingsStore, config: &SyncConfig) {
    settings.put(KEY_CHANNEL, &normalize_channel(&config.channel));
    settings.put(KEY_URL, &config.url);
    settings.put(KEY_USER, &config.user);
    settings.put(KEY_CF_ENDPOINT, &config.cf_endpoint);
    settings.put(KEY_CF_SPACE, &config.cf_space);
    settings.put(KEY_AUTO, if config.auto { "true" } else { "false" });
    settings.put(KEY_INTERVAL, &config.interval_hours.to_string());
}

/// Cloudflare 通道的远端根地址：`{endpoint}/s/{space}`。
pub fn cloudflare_root(config: &SyncConfig) -> String {
    let endpoint = config.cf_endpoint.trim().trim_end_matches('/');
    let space = config.cf_space.trim().trim_matches('/');
    format!("{endpoint}/s/{space}")
}

/// WebDAV 实际同步根。
///
/// 界面上用户只填账号根（如坚果云 `https://dav.jianguoyun.com/dav/`），
/// 应用统一落到其下的 `lifeboard` 子目录，避免把 `devices/`、`backups/`
/// 直接铺在账号根上；已经以 `lifeboard` 结尾时不再重复追加。
pub fn webdav_root(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    let last = trimmed.rsplit('/').next().unwrap_or_default();
    if last.eq_ignore_ascii_case("lifeboard") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/lifeboard")
    }
}

#[cfg(test)]
mod tests {
    use super::webdav_root;

    #[test]
    fn webdav_root_自动追加子目录且幂等() {
        assert_eq!(
            webdav_root("https://dav.jianguoyun.com/dav/"),
            "https://dav.jianguoyun.com/dav/lifeboard"
        );
        assert_eq!(
            webdav_root("https://dav.jianguoyun.com/dav/lifeboard/"),
            "https://dav.jianguoyun.com/dav/lifeboard"
        );
        assert_eq!(
            webdav_root("https://dav.jianguoyun.com/dav/LifeBoard"),
            "https://dav.jianguoyun.com/dav/LifeBoard"
        );
        assert_eq!(webdav_root(""), "");
    }
}

fn read_sealed(
    settings: &dyn SettingsStore,
    secret: &dyn SecretCodec,
    key: &str,
) -> Result<String, String> {
    if !settings.contains(key) {
        return Ok(String::new());
    }
    let raw = settings.get(key);
    if raw.is_empty() {
        return Ok(String::new());
    }
    let sealed = STANDARD
        .decode(raw)
        .map_err(|error| format!("同步凭据密文损坏：{error}"))?;
    let plain = secret.open(&sealed)?;
    String::from_utf8(plain).map_err(|_| "同步凭据不是合法文本".to_string())
}

fn write_sealed(
    settings: &dyn SettingsStore,
    secret: &dyn SecretCodec,
    key: &str,
    plain: &str,
) -> Result<(), String> {
    if plain.is_empty() {
        settings.put(key, "");
        return Ok(());
    }
    let sealed = secret.seal(plain.as_bytes())?;
    settings.put(key, &STANDARD.encode(sealed));
    Ok(())
}

pub fn read_password(
    settings: &dyn SettingsStore,
    secret: &dyn SecretCodec,
) -> Result<String, String> {
    read_sealed(settings, secret, KEY_PASSWORD)
}

/// 空串表示清除密码。
pub fn write_password(
    settings: &dyn SettingsStore,
    secret: &dyn SecretCodec,
    plain: &str,
) -> Result<(), String> {
    write_sealed(settings, secret, KEY_PASSWORD, plain)
}

pub fn read_token(
    settings: &dyn SettingsStore,
    secret: &dyn SecretCodec,
) -> Result<String, String> {
    read_sealed(settings, secret, KEY_CF_TOKEN)
}

/// 空串表示清除令牌。
pub fn write_token(
    settings: &dyn SettingsStore,
    secret: &dyn SecretCodec,
    plain: &str,
) -> Result<(), String> {
    write_sealed(settings, secret, KEY_CF_TOKEN, plain)
}

pub fn device_id(settings: &dyn SettingsStore) -> String {
    if settings.contains(KEY_DEVICE_ID) {
        let existing = settings.get(KEY_DEVICE_ID);
        if !existing.is_empty() {
            return existing;
        }
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0);
    let generated = format!("{:016x}", nanos ^ (u64::from(std::process::id()) << 32));
    settings.put(KEY_DEVICE_ID, &generated);
    generated
}

pub fn sync_dir() -> PathBuf {
    crate::core_host::lifeboard_dir().join("sync")
}

fn base_path(dir: &Path) -> PathBuf {
    dir.join("base.json.gz")
}

pub fn read_base(dir: &Path) -> Option<SyncSnapshot> {
    let bytes = std::fs::read(base_path(dir)).ok()?;
    decode_snapshot(&bytes).ok()
}

pub fn write_base(dir: &Path, snapshot: &SyncSnapshot) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|error| format!("创建同步目录失败：{error}"))?;
    let bytes = encode_snapshot(snapshot).map_err(|error| error.to_string())?;
    std::fs::write(base_path(dir), bytes).map_err(|error| format!("写入本地同步基线失败：{error}"))
}

pub fn status_json(settings: &dyn SettingsStore) -> Value {
    let stats: Value = settings
        .get(KEY_LAST_STATS)
        .parse()
        .unwrap_or_else(|_| Value::Null);
    let config = read_config(settings);
    json!({
        "channel": config.channel,
        "url": settings.get(KEY_URL),
        "user": settings.get(KEY_USER),
        "hasPassword": !settings.get(KEY_PASSWORD).is_empty(),
        "cfEndpoint": settings.get(KEY_CF_ENDPOINT),
        "cfSpace": settings.get(KEY_CF_SPACE),
        "hasToken": !settings.get(KEY_CF_TOKEN).is_empty(),
        "auto": config.auto,
        "intervalHours": config.interval_hours,
        "deviceId": settings.get(KEY_DEVICE_ID),
        "lastAt": settings.get(KEY_LAST_AT),
        "lastResult": settings.get(KEY_LAST_RESULT),
        "lastStats": stats,
        "scopes": lifeboard_core::services::sync::scopes::read(Some(settings)).to_setting(),
    })
}

pub fn record_success(settings: &dyn SettingsStore, stats: &Value) {
    settings.put(KEY_LAST_AT, &now_millis().to_string());
    settings.put(KEY_LAST_RESULT, "success");
    settings.put(KEY_LAST_STATS, &stats.to_string());
}

pub fn record_failure(settings: &dyn SettingsStore, message: &str) {
    settings.put(KEY_LAST_AT, &now_millis().to_string());
    settings.put(KEY_LAST_RESULT, &format!("failed: {message}"));
}

pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}
