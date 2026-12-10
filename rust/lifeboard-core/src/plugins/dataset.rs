//! 插件数据集总线契约（`ctx.dataset`）。
//!
//! 与 Kotlin `com.lifeboard.shared.repository.DatasetStore` 的语义逐项对齐：
//! 内容寻址 upsert、`seq` 只增不减、按游标分页、配额淘汰。
//!
//! ## 为什么 `seq` 永不重置
//!
//! `seq` 是 consumer 的游标基准。重置后 consumer 手里的 `nextSeq` 会指向
//! 一段不存在的数据，而且**不会报错**，表现为「同步成功但没有新数据」。
//! `replace` 清空记录后仍从 `lastSeq` 继续。
//!
//! ## 为什么按 payload 文本比较
//!
//! `data` 是插件自定 JSON，宿主没有字段语义。序列化文本相同即视为同一内容，
//! 这是唯一一种两端都能复现的比较方式。

use sha2::Digest;

/// 数据集默认限额（manifest 未声明时使用）。
pub const DEFAULT_MAX_RECORDS: i64 = 5000;
pub const DEFAULT_MAX_RECORD_BYTES: i64 = 8192;
/// 总量上限，超出后按 `seq` 从旧到新淘汰。
pub const DEFAULT_MAX_TOTAL_BYTES: i64 = 4 * 1024 * 1024;
/// manifest 可声明的最大数据集配额，防止极端配置放大数据库占用。
pub const MAX_RETENTION_DAYS: i64 = 36_500;
pub const MAX_DATASET_RECORDS: i64 = 50_000;
pub const MAX_DATASET_RECORD_BYTES: i64 = DEFAULT_MAX_TOTAL_BYTES;

/// 单次发布最多记录数与总字节数；超限整体报错，让 provider 分批。
pub const MAX_PUBLISH_RECORDS: usize = 500;
pub const MAX_PUBLISH_BYTES: usize = 1024 * 1024;

/// 单次查询最多返回条数。
pub const MAX_QUERY_RECORDS: i64 = 500;

/// `record.id` 长度上限。
pub const MAX_RECORD_ID_LENGTH: usize = 128;

/// 写入模式。默认 upsert；`replace` 先清空该数据集再写入（`seq` 不重置）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DatasetWriteMode {
    Upsert,
    Replace,
}

/// 一条待发布的记录。[`payload`] 是 `data` 的稳定 JSON 文本。
#[derive(Debug, Clone)]
pub struct DatasetPublishRecord {
    pub id: String,
    pub timestamp: i64,
    pub payload: String,
}

/// 一次发布请求。`max_records` / `max_record_bytes` / `retention_days` 来自 manifest 声明。
#[derive(Debug, Clone)]
pub struct DatasetPublishRequest {
    pub provider_plugin_id: String,
    pub provider_instance_id: String,
    pub dataset_key: String,
    pub schema_version: i64,
    pub mode: DatasetWriteMode,
    pub cursor: String,
    pub records: Vec<DatasetPublishRecord>,
    pub max_records: i64,
    pub max_record_bytes: i64,
    /// 保留天数；发布事务里顺带清理早于截止时间的记录
    pub retention_days: Option<i64>,
}

/// 一次发布的结果。
///
/// `evicted` 包含 `replace` 清掉的旧记录与配额淘汰的记录，与本次传入条数无关。
#[derive(Debug, Clone, Default)]
pub struct DatasetPublishResult {
    pub accepted: i64,
    pub unchanged: i64,
    pub rejected: i64,
    pub evicted: i64,
    pub last_seq: i64,
    pub updated_at: i64,
}

/// 一次增量读取请求。
#[derive(Debug, Clone)]
pub struct DatasetQueryRequest {
    pub provider_plugin_id: String,
    pub provider_instance_id: String,
    pub dataset_key: String,
    pub after_seq: i64,
    pub limit: i64,
}

/// 一条已落库的数据集记录。
#[derive(Debug, Clone)]
pub struct DatasetStoredRecord {
    pub seq: i64,
    pub id: String,
    pub timestamp: i64,
    pub payload: String,
}

/// 一次增量读取的结果。
///
/// `has_gap` 为真表示 `earliest_seq` 之前已有记录被淘汰，consumer 的游标
/// 追不回那段数据；**不能**当成「没有新数据」静默重置游标。
#[derive(Debug, Clone)]
pub struct DatasetQueryResult {
    pub records: Vec<DatasetStoredRecord>,
    pub next_seq: i64,
    pub has_more: bool,
    pub has_gap: bool,
    pub earliest_seq: Option<i64>,
    pub last_seq: i64,
    pub updated_at: i64,
}

/// 数据集元信息。
#[derive(Debug, Clone)]
pub struct DatasetInfo {
    pub record_count: i64,
    pub total_bytes: i64,
    pub last_seq: i64,
    pub earliest_seq: Option<i64>,
    pub updated_at: i64,
    pub schema_version: i64,
    pub cursor: String,
}

/// 授权判定请求：只描述「谁要读谁」，策略落在 `plugin_dataset_grant`。
#[derive(Debug, Clone)]
pub struct DatasetGrantRequest {
    pub consumer_plugin_id: String,
    pub provider_plugin_id: String,
    pub provider_instance_id: String,
    pub dataset_key: String,
    pub schema_version: i64,
}

/// 一条已写入的消费授权。
///
/// [declaration_digest] 绑定 provider 当前声明的 key/schema/展示名；
/// provider 改声明后旧授权自然失效，需重新询问用户。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DatasetGrantRecord {
    pub consumer_plugin_id: String,
    pub provider_plugin_id: String,
    pub provider_instance_id: String,
    pub dataset_key: String,
    pub schema_version: i64,
    pub declaration_digest: String,
    pub granted_at: i64,
}

/// provider 数据集声明的摘要，用于绑定读取授权。
///
/// 只摘要语义字段 `provider id + key + schema + displayName`；配额字段
/// （`retentionDays` / `maxRecords` / `maxRecordBytes`）不参与——调限额不该
/// 要求用户重新授权。拼接顺序与分隔符必须与 Kotlin
/// `DatasetDeclarationDigest` 完全一致，否则同一份授权在两端判定会不同。
pub fn declaration_digest(
    provider_plugin_id: &str,
    key: &str,
    schema: i64,
    display_name: Option<&str>,
) -> String {
    let canonical = format!(
        "{provider_plugin_id}\n{key}\n{schema}\n{}",
        display_name.unwrap_or("")
    );
    sha2::Sha256::digest(canonical.as_bytes())
        .iter()
        .map(|value| format!("{value:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 声明摘要只覆盖语义字段() {
        let a = declaration_digest("com.p", "bills", 1, Some("账单"));
        let b = declaration_digest("com.p", "bills", 1, Some("账单"));
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
        // provider / key / schema / displayName 任一变化都必须改变摘要
        assert_ne!(a, declaration_digest("com.q", "bills", 1, Some("账单")));
        assert_ne!(a, declaration_digest("com.p", "other", 1, Some("账单")));
        assert_ne!(a, declaration_digest("com.p", "bills", 2, Some("账单")));
        assert_ne!(a, declaration_digest("com.p", "bills", 1, None));
    }

    #[test]
    fn 摘要与_kotlin_拼接顺序一致() {
        // "com.example.p\nbills\n1\n账单" 的 SHA-256
        let expected = sha2::Sha256::digest("com.example.p\nbills\n1\n账单".as_bytes())
            .iter()
            .map(|value| format!("{value:02x}"))
            .collect::<String>();
        assert_eq!(
            declaration_digest("com.example.p", "bills", 1, Some("账单")),
            expected
        );
    }
}
