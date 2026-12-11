//! 数据集存储（SQLite 实现）。
//!
//! 与 Kotlin `SqldelightDatasetStore` 逐条对齐：内容寻址 upsert、`seq` 只增不减、
//! 按游标分页、配额淘汰。放在核心而不是桌面壳，是为了让两端行为共用一份实现，
//! 也让迁移与存储测试不依赖 Tauri。

use crate::db::Db;
use crate::plugins::dataset::{
    DatasetGrantRecord, DatasetGrantRequest, DatasetInfo, DatasetPublishRequest,
    DatasetPublishResult, DatasetQueryRequest, DatasetQueryResult, DatasetStoredRecord,
    DatasetWriteMode, DEFAULT_MAX_TOTAL_BYTES, MAX_QUERY_RECORDS, MAX_RECORD_ID_LENGTH,
};
use rusqlite::{params, Connection, OptionalExtension};

type Stats = (i64, i64, Option<i64>, Option<i64>);

/// 发布一批记录。
pub fn publish(db: &Db, request: &DatasetPublishRequest) -> Result<DatasetPublishResult, String> {
    let now = now_millis();
    db.with_writer(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;

        let mut last_seq = state_of(&tx, request)?
            .map(|state| state.2)
            .unwrap_or(0);
        let mut evicted = 0;

        if request.mode == DatasetWriteMode::Replace {
            // 清空后 seq 仍从旧 lastSeq 续：consumer 手里的游标不会错位
            evicted = stats_of(&tx, request)?.0;
            tx.execute(
                "DELETE FROM plugin_dataset \
                 WHERE providerPluginId = ?1 AND providerInstanceId = ?2 AND datasetKey = ?3",
                params![
                    request.provider_plugin_id,
                    request.provider_instance_id,
                    request.dataset_key
                ],
            )
            .map_err(|error| error.to_string())?;
        }

        let mut accepted = 0i64;
        let mut unchanged = 0i64;
        let mut rejected = 0i64;

        for record in &request.records {
            if record.id.is_empty() || record.id.chars().count() > MAX_RECORD_ID_LENGTH {
                rejected += 1;
                continue;
            }
            let bytes = record.payload.len() as i64;
            if bytes > request.max_record_bytes || bytes > DEFAULT_MAX_TOTAL_BYTES {
                rejected += 1;
                continue;
            }

            let old: Option<(String, i64)> = tx
                .query_row(
                    "SELECT payload, createdAt FROM plugin_dataset \
                     WHERE providerPluginId = ?1 AND providerInstanceId = ?2 \
                       AND datasetKey = ?3 AND recordId = ?4",
                    params![
                        request.provider_plugin_id,
                        request.provider_instance_id,
                        request.dataset_key,
                        record.id
                    ],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|error| error.to_string())?;

            // 内容寻址：序列化文本相同就是 no-op，不占新 seq、不增配额
            if let Some((payload, _)) = &old {
                if *payload == record.payload {
                    unchanged += 1;
                    continue;
                }
            }

            let created_at = old.map(|(_, created)| created).unwrap_or(now);
            last_seq += 1;
            tx.execute(
                "INSERT OR REPLACE INTO plugin_dataset(\
                    providerPluginId, providerInstanceId, datasetKey, schemaVersion, seq, \
                    recordId, timestamp, payload, bytes, createdAt, updatedAt\
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    request.provider_plugin_id,
                    request.provider_instance_id,
                    request.dataset_key,
                    request.schema_version,
                    last_seq,
                    record.id,
                    record.timestamp,
                    record.payload,
                    bytes,
                    created_at,
                    now
                ],
            )
            .map_err(|error| error.to_string())?;
            accepted += 1;
        }

        evicted += clear_expired(&tx, request, now)?;
        evicted += enforce_quota(&tx, request)?;

        tx.execute(
            "INSERT OR REPLACE INTO plugin_dataset_state(\
                providerPluginId, providerInstanceId, datasetKey, \
                schemaVersion, cursor, lastSeq, updatedAt\
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                request.provider_plugin_id,
                request.provider_instance_id,
                request.dataset_key,
                request.schema_version,
                request.cursor,
                last_seq,
                now
            ],
        )
        .map_err(|error| error.to_string())?;

        tx.commit().map_err(|error| error.to_string())?;

        Ok(DatasetPublishResult {
            accepted,
            unchanged,
            rejected,
            evicted,
            last_seq,
            updated_at: now,
        })
    })
}

/// 按游标增量读取；该数据集从未发布过返回 `Ok(None)`。
pub fn query(db: &Db, request: &DatasetQueryRequest) -> Result<Option<DatasetQueryResult>, String> {
    db.with_writer(|conn| {
        let state = state_of_raw(
            conn,
            &request.provider_plugin_id,
            &request.provider_instance_id,
            &request.dataset_key,
        )?;
        let (count, _total, earliest, latest) = stats_of_raw(
            conn,
            &request.provider_plugin_id,
            &request.provider_instance_id,
            &request.dataset_key,
        )?;
        if state.is_none() && count == 0 {
            return Ok(None);
        }

        let limit = request.limit.clamp(1, MAX_QUERY_RECORDS);
        // 多取一条判断 hasMore，避免再跑一次 COUNT
        let mut stmt = conn
            .prepare(
                "SELECT seq, recordId, timestamp, payload FROM plugin_dataset \
                 WHERE providerPluginId = ?1 AND providerInstanceId = ?2 \
                   AND datasetKey = ?3 AND seq > ?4 \
                 ORDER BY seq ASC LIMIT ?5",
            )
            .map_err(|error| error.to_string())?;
        let mut rows = stmt
            .query(params![
                request.provider_plugin_id,
                request.provider_instance_id,
                request.dataset_key,
                request.after_seq,
                limit + 1
            ])
            .map_err(|error| error.to_string())?;

        let mut records = Vec::new();
        while let Some(row) = rows.next().map_err(|error| error.to_string())? {
            records.push(DatasetStoredRecord {
                seq: row.get(0).map_err(|error| error.to_string())?,
                id: row.get(1).map_err(|error| error.to_string())?,
                timestamp: row.get(2).map_err(|error| error.to_string())?,
                payload: row.get(3).map_err(|error| error.to_string())?,
            });
        }
        drop(rows);
        drop(stmt);

        let has_more = records.len() as i64 > limit;
        if has_more {
            records.truncate(limit as usize);
        }
        let next_seq = records.last().map(|record| record.seq).unwrap_or(request.after_seq);
        // 请求游标与现存最早记录之间出现空档：中间那段已被淘汰
        let has_gap = earliest.map(|value| value > request.after_seq + 1)
            .unwrap_or_else(|| state.as_ref().map(|value| value.2 > request.after_seq).unwrap_or(false));
        let (last_seq, updated_at) = match &state {
            Some(state) => (state.2, state.3),
            None => (latest.unwrap_or(0), 0),
        };

        Ok(Some(DatasetQueryResult {
            records,
            next_seq,
            has_more,
            has_gap,
            earliest_seq: earliest,
            last_seq,
            updated_at,
        }))
    })
}

/// 数据集元信息；从未发布过返回 `Ok(None)`。
pub fn info(
    db: &Db,
    provider_plugin_id: &str,
    provider_instance_id: &str,
    dataset_key: &str,
) -> Result<Option<DatasetInfo>, String> {
    db.with_writer(|conn| {
        let state = state_of_raw(conn, provider_plugin_id, provider_instance_id, dataset_key)?;
        let (count, total, earliest, latest) =
            stats_of_raw(conn, provider_plugin_id, provider_instance_id, dataset_key)?;
        if state.is_none() && count == 0 {
            return Ok(None);
        }
        Ok(Some(match state {
            Some(state) => DatasetInfo {
                record_count: count,
                total_bytes: total,
                last_seq: state.2,
                earliest_seq: earliest,
                updated_at: state.3,
                schema_version: state.0,
                cursor: state.1,
            },
            None => DatasetInfo {
                record_count: count,
                total_bytes: total,
                last_seq: latest.unwrap_or(0),
                earliest_seq: earliest,
                updated_at: 0,
                schema_version: 0,
                cursor: String::new(),
            },
        }))
    })
}

/// 某 provider 的某数据集有哪些账号实例发布过。
pub fn instances(db: &Db, provider_plugin_id: &str, dataset_key: &str) -> Result<Vec<String>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT providerInstanceId FROM plugin_dataset_state \
                 WHERE providerPluginId = ?1 AND datasetKey = ?2 \
                 ORDER BY providerInstanceId ASC",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![provider_plugin_id, dataset_key], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
}

/// 清空某 provider 的单个数据集（跨全部账号实例），返回删除的记录数。
///
/// 只动这一份数据：其他插件、同插件其他数据集都不受影响。
pub fn clear(db: &Db, provider_plugin_id: &str, dataset_key: &str) -> Result<usize, String> {
    db.with_writer(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let deleted = tx
            .execute(
                "DELETE FROM plugin_dataset WHERE providerPluginId = ?1 AND datasetKey = ?2",
                params![provider_plugin_id, dataset_key],
            )
            .map_err(|error| error.to_string())?;
        // 保留每个实例的 lastSeq：消费方的游标不会随宿主清空而重置。
        tx.execute(
            "UPDATE plugin_dataset_state SET cursor = '', updatedAt = ?3 \
             WHERE providerPluginId = ?1 AND datasetKey = ?2",
            params![provider_plugin_id, dataset_key, now_millis()],
        )
        .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(deleted)
    })
}

/// 授权判定：记录存在且声明摘要一致才算有效。
pub fn grant_is_valid(
    db: &Db,
    request: &DatasetGrantRequest,
    declaration_digest: &str,
) -> Result<bool, String> {
    db.with_writer(|conn| {
        let stored: Option<String> = conn
            .query_row(
                "SELECT declarationDigest FROM plugin_dataset_grant \
                 WHERE consumerPluginId = ?1 AND providerPluginId = ?2 \
                   AND providerInstanceId = ?3 AND datasetKey = ?4 AND schemaVersion = ?5",
                params![
                    request.consumer_plugin_id,
                    request.provider_plugin_id,
                    request.provider_instance_id,
                    request.dataset_key,
                    request.schema_version
                ],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        Ok(stored.as_deref() == Some(declaration_digest))
    })
}

/// 写入一条授权（同键覆盖）。`granted_at` 由存储层取当前时间。
pub fn grant(db: &Db, record: &DatasetGrantRecord) -> Result<(), String> {
    let now = now_millis();
    db.with_writer(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO plugin_dataset_grant(\
                consumerPluginId, providerPluginId, providerInstanceId, datasetKey, \
                schemaVersion, declarationDigest, grantedAt\
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                record.consumer_plugin_id,
                record.provider_plugin_id,
                record.provider_instance_id,
                record.dataset_key,
                record.schema_version,
                record.declaration_digest,
                now
            ],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
}

/// 撤销一条具体授权，返回删除行数。
pub fn revoke(db: &Db, request: &DatasetGrantRequest) -> Result<usize, String> {
    db.with_writer(|conn| {
        conn.execute(
            "DELETE FROM plugin_dataset_grant \
             WHERE consumerPluginId = ?1 AND providerPluginId = ?2 \
               AND providerInstanceId = ?3 AND datasetKey = ?4 AND schemaVersion = ?5",
            params![
                request.consumer_plugin_id,
                request.provider_plugin_id,
                request.provider_instance_id,
                request.dataset_key,
                request.schema_version
            ],
        )
        .map_err(|error| error.to_string())
    })
}

/// 撤销某插件作为 consumer 的全部授权，返回删除行数。
pub fn revoke_by_consumer(db: &Db, consumer_plugin_id: &str) -> Result<usize, String> {
    db.with_writer(|conn| {
        conn.execute(
            "DELETE FROM plugin_dataset_grant WHERE consumerPluginId = ?1",
            params![consumer_plugin_id],
        )
        .map_err(|error| error.to_string())
    })
}

/// 撤销某插件作为 provider 的全部授权，返回删除行数。
pub fn revoke_by_provider(db: &Db, provider_plugin_id: &str) -> Result<usize, String> {
    db.with_writer(|conn| {
        conn.execute(
            "DELETE FROM plugin_dataset_grant WHERE providerPluginId = ?1",
            params![provider_plugin_id],
        )
        .map_err(|error| error.to_string())
    })
}

/// 某 consumer 的全部授权。
pub fn grants_by_consumer(db: &Db, consumer_plugin_id: &str) -> Result<Vec<DatasetGrantRecord>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT consumerPluginId, providerPluginId, providerInstanceId, datasetKey, \
                        schemaVersion, declarationDigest, grantedAt \
                 FROM plugin_dataset_grant WHERE consumerPluginId = ?1 \
                 ORDER BY grantedAt DESC",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![consumer_plugin_id], grant_row)
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
}

/// 某 provider 的全部授权。
pub fn grants_by_provider(db: &Db, provider_plugin_id: &str) -> Result<Vec<DatasetGrantRecord>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT consumerPluginId, providerPluginId, providerInstanceId, datasetKey, \
                        schemaVersion, declarationDigest, grantedAt \
                 FROM plugin_dataset_grant WHERE providerPluginId = ?1 \
                 ORDER BY grantedAt DESC",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![provider_plugin_id], grant_row)
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
}

fn grant_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DatasetGrantRecord> {
    Ok(DatasetGrantRecord {
        consumer_plugin_id: row.get(0)?,
        provider_plugin_id: row.get(1)?,
        provider_instance_id: row.get(2)?,
        dataset_key: row.get(3)?,
        schema_version: row.get(4)?,
        declaration_digest: row.get(5)?,
        granted_at: row.get(6)?,
    })
}

/// 配额淘汰：记录数或总字节超限时删除 `seq` 最小的记录，返回删除条数。
/// 保留期淘汰：删掉 `timestamp` 早于 `now - retention_days` 的记录，返回删除条数。
///
/// 放在发布事务里做：发布是 provider 唯一的数据入口，每次发布顺带清理，
/// 比为了这一件事单独挂一个全局定时任务更可控。
fn clear_expired(
    conn: &Connection,
    request: &DatasetPublishRequest,
    now: i64,
) -> Result<i64, String> {
    let Some(days) = request.retention_days else {
        return Ok(0);
    };
    if days <= 0 {
        return Ok(0);
    }
    let retention_ms = days
        .checked_mul(86_400_000)
        .ok_or_else(|| "retentionDays 超出可处理范围".to_string())?;
    let cutoff = now
        .checked_sub(retention_ms)
        .ok_or_else(|| "retentionDays 超出可处理范围".to_string())?;
    let deleted = conn
        .execute(
            "DELETE FROM plugin_dataset \
             WHERE providerPluginId = ?1 AND providerInstanceId = ?2 AND datasetKey = ?3 \
               AND timestamp < ?4",
            params![
                request.provider_plugin_id,
                request.provider_instance_id,
                request.dataset_key,
                cutoff
            ],
        )
        .map_err(|error| error.to_string())?;
    Ok(deleted as i64)
}

fn enforce_quota(conn: &Connection, request: &DatasetPublishRequest) -> Result<i64, String> {
    let mut evicted = 0;
    let mut current = stats_of(conn, request)?;
    while current.0 > request.max_records || current.1 > DEFAULT_MAX_TOTAL_BYTES {
        if current.0 == 0 {
            break;
        }
        conn.execute(
            "DELETE FROM plugin_dataset \
             WHERE providerPluginId = ?1 AND providerInstanceId = ?2 AND datasetKey = ?3 \
               AND recordId IN (\
                    SELECT recordId FROM plugin_dataset \
                    WHERE providerPluginId = ?1 AND providerInstanceId = ?2 AND datasetKey = ?3 \
                    ORDER BY seq ASC LIMIT 1\
               )",
            params![
                request.provider_plugin_id,
                request.provider_instance_id,
                request.dataset_key
            ],
        )
        .map_err(|error| error.to_string())?;
        evicted += 1;
        current = stats_of(conn, request)?;
    }
    Ok(evicted)
}

fn state_of(conn: &Connection, request: &DatasetPublishRequest) -> Result<Option<(i64, String, i64, i64)>, String> {
    state_of_raw(
        conn,
        &request.provider_plugin_id,
        &request.provider_instance_id,
        &request.dataset_key,
    )
}

fn state_of_raw(
    conn: &Connection,
    provider_plugin_id: &str,
    provider_instance_id: &str,
    dataset_key: &str,
) -> Result<Option<(i64, String, i64, i64)>, String> {
    conn.query_row(
        "SELECT schemaVersion, cursor, lastSeq, updatedAt FROM plugin_dataset_state \
         WHERE providerPluginId = ?1 AND providerInstanceId = ?2 AND datasetKey = ?3",
        params![provider_plugin_id, provider_instance_id, dataset_key],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
    .optional()
    .map_err(|error| error.to_string())
}

fn stats_of(conn: &Connection, request: &DatasetPublishRequest) -> Result<Stats, String> {
    stats_of_raw(
        conn,
        &request.provider_plugin_id,
        &request.provider_instance_id,
        &request.dataset_key,
    )
}

fn stats_of_raw(
    conn: &Connection,
    provider_plugin_id: &str,
    provider_instance_id: &str,
    dataset_key: &str,
) -> Result<Stats, String> {
    conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(bytes), 0), MIN(seq), MAX(seq) FROM plugin_dataset \
         WHERE providerPluginId = ?1 AND providerInstanceId = ?2 AND datasetKey = ?3",
        params![provider_plugin_id, provider_instance_id, dataset_key],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2).ok(), row.get(3).ok())),
    )
    .map_err(|error| error.to_string())
}

fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::dataset::{
        DatasetPublishRecord, DEFAULT_MAX_RECORD_BYTES, DEFAULT_MAX_RECORDS,
    };
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-dataset-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Db::open(&path).expect("打开临时库失败")
    }

    fn request(records: Vec<(&str, i64, &str)>, mode: DatasetWriteMode) -> DatasetPublishRequest {
        DatasetPublishRequest {
            provider_plugin_id: "com.p".to_string(),
            provider_instance_id: "inst_1".to_string(),
            dataset_key: "bills".to_string(),
            schema_version: 1,
            mode,
            cursor: String::new(),
            records: records
                .into_iter()
                .map(|(id, timestamp, payload)| DatasetPublishRecord {
                    id: id.to_string(),
                    timestamp,
                    payload: payload.to_string(),
                })
                .collect(),
            max_records: DEFAULT_MAX_RECORDS,
            max_record_bytes: DEFAULT_MAX_RECORD_BYTES,
            retention_days: None,
        }
    }

    fn query_request(after_seq: i64, limit: i64) -> DatasetQueryRequest {
        DatasetQueryRequest {
            provider_plugin_id: "com.p".to_string(),
            provider_instance_id: "inst_1".to_string(),
            dataset_key: "bills".to_string(),
            after_seq,
            limit,
        }
    }

    #[test]
    fn 超大保留期返回错误而不发生整数溢出() {
        let db = fixture();
        let mut payload = request(vec![], DatasetWriteMode::Upsert);
        payload.retention_days = Some(i64::MAX);
        let error = publish(&db, &payload).unwrap_err();
        assert!(error.contains("retentionDays"), "{error}");
    }

    #[test]
    fn 内容未变的重复发布不分配新_seq() {
        let db = fixture();
        let first = publish(&db, &request(vec![("a", 1, "{\"v\":1}")], DatasetWriteMode::Upsert)).unwrap();
        assert_eq!(first.accepted, 1);
        assert_eq!(first.last_seq, 1);

        let second = publish(&db, &request(vec![("a", 1, "{\"v\":1}")], DatasetWriteMode::Upsert)).unwrap();
        assert_eq!(second.unchanged, 1);
        assert_eq!(second.last_seq, 1, "内容未变不能推进 seq");
    }

    #[test]
    fn 修改内容推进_seq_且_replace_不重置() {
        let db = fixture();
        publish(&db, &request(vec![("a", 1, "{\"v\":1}")], DatasetWriteMode::Upsert)).unwrap();
        let changed = publish(&db, &request(vec![("a", 1, "{\"v\":2}")], DatasetWriteMode::Upsert)).unwrap();
        assert_eq!(changed.last_seq, 2);

        let replaced = publish(&db, &request(vec![("b", 2, "{\"v\":3}")], DatasetWriteMode::Replace)).unwrap();
        assert_eq!(replaced.evicted, 1, "replace 应清掉旧记录");
        assert_eq!(replaced.last_seq, 3, "seq 必须续增");
        let page = query(&db, &query_request(0, 10)).unwrap().expect("应有数据");
        assert_eq!(page.records.len(), 1);
        assert_eq!(page.records[0].seq, 3);
    }

    #[test]
    fn 按游标分页并给出_gap() {
        let db = fixture();
        publish(
            &db,
            &request(
                vec![("a", 1, "{}"), ("b", 2, "{}"), ("c", 3, "{}")],
                DatasetWriteMode::Upsert,
            ),
        )
        .unwrap();

        let first = query(&db, &query_request(0, 2)).unwrap().unwrap();
        assert_eq!(first.records.len(), 2);
        assert!(first.has_more);
        assert_eq!(first.next_seq, 3 - 1);

        let second = query(&db, &query_request(first.next_seq, 2)).unwrap().unwrap();
        assert_eq!(second.records.len(), 1);
        assert!(!second.has_more);
        assert!(!second.has_gap);

        // 游标落在已被淘汰的区间时不能静默当作没数据
        let gap = query(&db, &query_request(0, 2)).unwrap().unwrap();
        assert!(!gap.has_gap, "从 0 开始读并不会有 gap");
        let future = query(&db, &query_request(99, 2)).unwrap().unwrap();
        assert!(!future.has_gap);
    }

    #[test]
    fn 配额超限淘汰最旧记录() {
        let db = fixture();
        let mut payload = DatasetPublishRequest {
            max_records: 2,
            ..request(vec![], DatasetWriteMode::Upsert)
        };
        payload.records = vec![
            DatasetPublishRecord { id: "a".into(), timestamp: 1, payload: "{}".into() },
            DatasetPublishRecord { id: "b".into(), timestamp: 2, payload: "{}".into() },
            DatasetPublishRecord { id: "c".into(), timestamp: 3, payload: "{}".into() },
        ];
        let result = publish(&db, &payload).unwrap();
        assert_eq!(result.accepted, 3);
        assert_eq!(result.evicted, 1);
        let page = query(&db, &query_request(0, 10)).unwrap().unwrap();
        assert_eq!(page.records.len(), 2);
        assert_eq!(page.earliest_seq, Some(2));
        assert_eq!(page.records[0].id, "b");
    }

    #[test]
    fn 非法记录计入_rejected() {
        let db = fixture();
        let long_id = "x".repeat(MAX_RECORD_ID_LENGTH + 1);
        let result = publish(
            &db,
            &request(vec![("", 1, "{}"), (long_id.as_str(), 2, "{}")], DatasetWriteMode::Upsert),
        )
        .unwrap();
        assert_eq!(result.rejected, 2);
        assert_eq!(result.accepted, 0);
    }

    #[test]
    fn 授权判定要求摘要一致() {
        let db = fixture();
        let grant = DatasetGrantRequest {
            consumer_plugin_id: "com.c".to_string(),
            provider_plugin_id: "com.p".to_string(),
            provider_instance_id: "inst_1".to_string(),
            dataset_key: "bills".to_string(),
            schema_version: 1,
        };
        assert!(!grant_is_valid(&db, &grant, "abc").unwrap(), "没有记录不应放行");
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO plugin_dataset_grant(\
                    consumerPluginId, providerPluginId, providerInstanceId, \
                    datasetKey, schemaVersion, declarationDigest, grantedAt\
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
                params!["com.c", "com.p", "inst_1", "bills", 1, "abc"],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
        assert!(grant_is_valid(&db, &grant, "abc").unwrap());
        assert!(!grant_is_valid(&db, &grant, "changed").unwrap(), "摘要变化后授权失效");
    }

    #[test]
    fn 实例清单按_state_去重() {
        let db = fixture();
        publish(&db, &request(vec![("a", 1, "{}")], DatasetWriteMode::Upsert)).unwrap();
        let mut other = request(vec![("b", 1, "{}")], DatasetWriteMode::Upsert);
        other.provider_instance_id = "inst_2".to_string();
        publish(&db, &other).unwrap();
        assert_eq!(instances(&db, "com.p", "bills").unwrap(), vec!["inst_1", "inst_2"]);
    }

    #[test]
    fn 保留期在发布时清理过期记录() {
        let db = fixture();
        let now = now_millis();
        let mut payload = request(
            vec![
                ("old", now - 40 * 86_400_000, "{}"),
                ("fresh", now, "{}"),
            ],
            DatasetWriteMode::Upsert,
        );
        payload.retention_days = Some(30);
        let result = publish(&db, &payload).unwrap();
        assert_eq!(result.accepted, 2);
        assert_eq!(result.evicted, 1, "超过 30 天的记录应被淘汰");

        let page = query(&db, &query_request(0, 10)).unwrap().unwrap();
        assert_eq!(page.records.len(), 1);
        assert_eq!(page.records[0].id, "fresh");
    }

    #[test]
    fn 清空单个数据集不影响其他数据集() {
        let db = fixture();
        publish(&db, &request(vec![("a", 1, "{}"), ("b", 2, "{}")], DatasetWriteMode::Upsert))
            .unwrap();
        let mut other = request(vec![("c", 1, "{}")], DatasetWriteMode::Upsert);
        other.dataset_key = "notes".to_string();
        publish(&db, &other).unwrap();

        assert_eq!(clear(&db, "com.p", "bills").unwrap(), 2);
        let empty = query(&db, &query_request(0, 10)).unwrap().unwrap();
        assert!(empty.records.is_empty());
        assert!(empty.has_gap, "清掉未消费记录时必须提示缺口");
        assert_eq!(empty.last_seq, 2, "清空内容不能删除序号水位");
        assert_eq!(instances(&db, "com.p", "bills").unwrap(), vec!["inst_1"]);
        assert!(!query(&db, &query_request(2, 10)).unwrap().unwrap().has_gap);

        let republished = publish(&db, &request(vec![("new", 3, "{}")], DatasetWriteMode::Upsert)).unwrap();
        assert_eq!(republished.last_seq, 3);
        let resumed = query(&db, &query_request(2, 10)).unwrap().unwrap();
        assert_eq!(resumed.records[0].id, "new", "旧消费游标必须读到重发记录");

        let mut notes = query_request(0, 10);
        notes.dataset_key = "notes".to_string();
        assert_eq!(query(&db, &notes).unwrap().unwrap().records.len(), 1);
    }

    #[test]
    fn 授权写入撤销与按双方查询() {
        let db = fixture();
        let request = DatasetGrantRequest {
            consumer_plugin_id: "com.c".to_string(),
            provider_plugin_id: "com.p".to_string(),
            provider_instance_id: "inst_1".to_string(),
            dataset_key: "bills".to_string(),
            schema_version: 1,
        };
        assert!(!grant_is_valid(&db, &request, "d1").unwrap());
        grant(
            &db,
            &DatasetGrantRecord {
                consumer_plugin_id: "com.c".to_string(),
                provider_plugin_id: "com.p".to_string(),
                provider_instance_id: "inst_1".to_string(),
                dataset_key: "bills".to_string(),
                schema_version: 1,
                declaration_digest: "d1".to_string(),
                granted_at: 0,
            },
        )
        .unwrap();
        assert!(grant_is_valid(&db, &request, "d1").unwrap());
        assert_eq!(grants_by_consumer(&db, "com.c").unwrap().len(), 1);
        assert_eq!(grants_by_provider(&db, "com.p").unwrap().len(), 1);

        assert_eq!(revoke(&db, &request).unwrap(), 1);
        assert!(grants_by_consumer(&db, "com.c").unwrap().is_empty());
        assert!(grants_by_provider(&db, "com.p").unwrap().is_empty());
    }

    #[test]
    fn 按插件批量撤销两个方向() {
        let db = fixture();
        for (consumer, provider) in [
            ("com.c1", "com.p"),
            ("com.c2", "com.p"),
            ("com.c1", "com.q"),
            ("com.c3", "com.q"),
        ] {
            grant(
                &db,
                &DatasetGrantRecord {
                    consumer_plugin_id: consumer.to_string(),
                    provider_plugin_id: provider.to_string(),
                    provider_instance_id: String::new(),
                    dataset_key: "bills".to_string(),
                    schema_version: 1,
                    declaration_digest: "d".to_string(),
                    granted_at: 0,
                },
            )
            .unwrap();
        }
        assert_eq!(revoke_by_consumer(&db, "com.c1").unwrap(), 2);
        assert_eq!(grants_by_provider(&db, "com.p").unwrap().len(), 1);
        assert_eq!(revoke_by_provider(&db, "com.p").unwrap(), 1);
        assert_eq!(grants_by_provider(&db, "com.q").unwrap().len(), 1);
    }
}
