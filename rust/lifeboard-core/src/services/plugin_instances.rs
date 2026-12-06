//! 插件账号实例的增删改（宿主无关）。
//!
//! 表结构见 `PluginInstance.sq`：主键 `(pluginId, instanceId)`，默认实例
//! `instanceId = ''`。删除是软删（`deletedAt`），历史指标一条都不动。

use crate::db::Db;
use crate::platform::plugin::PluginInstanceInfo;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_INSTANCE_LABEL: &str = "默认账号";

/// 新建账号实例；先保证默认实例落库，避免「只有新账号、默认账号凭空消失」。
pub fn create(db: &Db, plugin_id: &str, label: &str) -> Option<PluginInstanceInfo> {
    let now = now_ms();
    let trimmed = label.trim().to_string();
    db.with_writer(|conn| {
        conn.execute(
            "INSERT OR IGNORE INTO plugin_instance \
             (instanceId, pluginId, label, createdAt, updatedAt, deletedAt) \
             VALUES ('', ?1, ?2, ?3, ?3, NULL)",
            rusqlite::params![plugin_id, DEFAULT_INSTANCE_LABEL, now],
        )
        .map_err(|error| error.to_string())?;
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM plugin_instance \
                 WHERE pluginId = ?1 AND deletedAt IS NULL",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        let label = if trimmed.is_empty() {
            format!("账号 {}", count + 1)
        } else {
            trimmed.clone()
        };
        let instance_id = next_instance_id();
        conn.execute(
            "INSERT INTO plugin_instance \
             (instanceId, pluginId, label, createdAt, updatedAt, deletedAt) \
             VALUES (?1, ?2, ?3, ?4, ?4, NULL)",
            rusqlite::params![instance_id, plugin_id, label, now],
        )
        .map_err(|error| error.to_string())?;
        Ok(PluginInstanceInfo {
            instance_id,
            label,
        })
    })
    .ok()
}

/// 实例改名；label 为空视为无效。
pub fn rename(db: &Db, plugin_id: &str, instance_id: &str, label: &str) -> bool {
    let label = label.trim();
    if label.is_empty() {
        return false;
    }
    db.with_writer(|conn| {
        conn.execute(
            "UPDATE plugin_instance SET label = ?1, updatedAt = ?2 \
             WHERE pluginId = ?3 AND instanceId = ?4",
            rusqlite::params![label, now_ms(), plugin_id, instance_id],
        )
        .map_err(|error| error.to_string())
    })
    .map(|rows| rows > 0)
    .unwrap_or(false)
}

/// 软删实例；默认实例不允许删除（它承载升级前的历史数据）。
pub fn delete(db: &Db, plugin_id: &str, instance_id: &str) -> bool {
    if instance_id.is_empty() {
        return false;
    }
    let now = now_ms();
    db.with_writer(|conn| {
        conn.execute(
            "UPDATE plugin_instance SET deletedAt = ?1, updatedAt = ?1 \
             WHERE pluginId = ?2 AND instanceId = ?3 AND deletedAt IS NULL",
            rusqlite::params![now, plugin_id, instance_id],
        )
        .map_err(|error| error.to_string())
    })
    .map(|rows| rows > 0)
    .unwrap_or(false)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or_default()
}

/// 生成 `inst_` + 12 位十六进制；时间戳 + 进程内自增，够用且不引入随机数依赖。
fn next_instance_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or_default();
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mixed = nanos.rotate_left(17) ^ seq.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    format!("inst_{:012x}", mixed & 0x0000_FFFF_FFFF_FFFF)
}

#[cfg(test)]
mod tests {
    use super::*;

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-instances-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Db::open(&path).expect("打开临时库失败")
    }

    #[test]
    fn 新建账号自动补默认实例且默认名递增() {
        let db = fixture();
        let first = create(&db, "demo", "").expect("创建失败");
        assert!(first.instance_id.starts_with("inst_"));
        // 默认实例已落库，所以第一个新账号是「账号 2」
        assert_eq!(first.label, "账号 2");
        let second = create(&db, "demo", "  老王  ").expect("创建失败");
        assert_eq!(second.label, "老王", "自定义名会去掉首尾空白");
        assert_ne!(first.instance_id, second.instance_id);
    }

    #[test]
    fn 改名与删除只作用于非默认实例() {
        let db = fixture();
        let created = create(&db, "demo", "").expect("创建失败");
        assert!(rename(&db, "demo", &created.instance_id, "小号"));
        assert!(!rename(&db, "demo", &created.instance_id, "   "));
        // 默认实例承载升级前的历史数据，不允许删
        assert!(!delete(&db, "demo", ""));
        assert!(delete(&db, "demo", &created.instance_id));
        // 已软删的实例再次删除返回 false
        assert!(!delete(&db, "demo", &created.instance_id));
    }
}
