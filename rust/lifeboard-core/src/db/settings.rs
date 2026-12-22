//! SQLite 版 `SettingsStore`（schema v26 的 `app_setting` 表）。
//!
//! Rust 侧原 trait 只有字符串读写；为了避免与 Kotlin 的类型化读写互相破坏，
//! 这里在写入时保留已有键的非字符串类型并做基本规范化：
//! - 已有 `int`/`long`：能解析为 i64 时按十进制规范化，否则退化为 string；
//! - 已有 `bool`：`true/false/1/0` 规范化为 `true`/`false`，否则退化为 string；
//! - 新键或 string 类型：按 string 写入。
//!
//! 已知键的完整类型表由后续共享契约维护；本实现保证类型不会因为一次 Rust
//! 写入而静默丢失。

use crate::db::Db;
use crate::platform::{settings_keys, SettingsStore};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct DbSettingsStore {
    db: Arc<Db>,
}

impl DbSettingsStore {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }
}

impl SettingsStore for DbSettingsStore {
    fn contains(&self, key: &str) -> bool {
        self.db
            .with_writer(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM app_setting WHERE `key` = ?1",
                    [key],
                    |row| row.get::<_, i64>(0),
                )
                .map(|count| count > 0)
                .map_err(|error| error.to_string())
            })
            .unwrap_or(false)
    }

    fn get(&self, key: &str) -> String {
        self.db
            .with_writer(|conn| {
                conn.query_row(
                    "SELECT `value` FROM app_setting WHERE `key` = ?1",
                    [key],
                    |row| row.get::<_, String>(0),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap_or_default()
    }

    fn put(&self, key: &str, value: &str) {
        let _ = self.db.with_writer(|conn| {
            let existing_type: Option<String> = conn
                .query_row(
                    "SELECT `valueType` FROM app_setting WHERE `key` = ?1",
                    [key],
                    |row| row.get(0),
                )
                .ok();
            let (value_type, normalized) = normalize_value(key, existing_type.as_deref(), value);
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0);
            conn.execute(
                "INSERT INTO app_setting (`key`, `value`, `valueType`, `updatedAt`) \
                 VALUES (?1, ?2, ?3, ?4) \
                 ON CONFLICT(`key`) DO UPDATE SET \
                 `value` = excluded.`value`, \
                 `valueType` = excluded.`valueType`, \
                 `updatedAt` = excluded.`updatedAt`",
                rusqlite::params![key, normalized, value_type, now],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        });
    }
}

fn normalize_value(key: &str, existing_type: Option<&str>, value: &str) -> (String, String) {
    if settings_keys::type_of(key) == settings_keys::BOOL {
        return match value.trim().to_ascii_lowercase().as_str() {
            "true" | "1" => ("bool".to_string(), "true".to_string()),
            "false" | "0" => ("bool".to_string(), "false".to_string()),
            _ => ("string".to_string(), value.to_string()),
        };
    }
    match existing_type {
        Some("int") | Some("long") => match value.trim().parse::<i64>() {
            Ok(parsed) => (existing_type.unwrap_or("string").to_string(), parsed.to_string()),
            Err(_) => ("string".to_string(), value.to_string()),
        },
        Some("bool") => match value.trim().to_ascii_lowercase().as_str() {
            "true" | "1" => ("bool".to_string(), "true".to_string()),
            "false" | "0" => ("bool".to_string(), "false".to_string()),
            _ => ("string".to_string(), value.to_string()),
        },
        _ => ("string".to_string(), value.to_string()),
    }
}
