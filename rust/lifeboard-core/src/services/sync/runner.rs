//! 一次完整同步的编排：拉取 → 合并 → 落地 → 回传。
//!
//! 远端布局（与 I_solutions 9.1 一致）：
//!
//! ```text
//! {root}/devices.json                 设备列表
//! {root}/devices/{deviceId}.json.gz   每设备自己的当前视图
//! {root}/backups/{deviceId}.json.gz   本设备上一版（单份即可回滚）
//! ```

use serde::{Deserialize, Serialize};

use super::transport::{join_url, SyncTransport, TransportError};
use super::{
    apply_settings, decode_snapshot, encode_snapshot,
    merge_snapshots, ApplyStats, MergeStats, SyncError, SyncSnapshot, SyncTables, FORMAT_VERSION,
};
use crate::db::Db;
use crate::platform::SettingsStore;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct DeviceList {
    #[serde(default)]
    devices: Vec<String>,
}

/// 同步结果。`merged` 交给宿主持久化成本地下次的 base。
#[derive(Debug)]
pub struct SyncOutcome {
    pub merged: SyncSnapshot,
    pub stats: MergeStats,
    pub applied: ApplyStats,
    pub devices: usize,
}

/// 执行一次同步。`base` 是上一次成功同步的快照，首次同步传 `None`。
pub fn run_sync(
    transport: &dyn SyncTransport,
    root: &str,
    db: &Db,
    device_id: &str,
    settings: Option<&dyn SettingsStore>,
    base: Option<&SyncSnapshot>,
) -> Result<SyncOutcome, SyncError> {
    transport.ensure_dir(root).map_err(SyncError::from)?;
    transport
        .ensure_dir(&join_url(root, "devices"))
        .map_err(SyncError::from)?;
    transport
        .ensure_dir(&join_url(root, "backups"))
        .map_err(SyncError::from)?;

    let devices_url = join_url(root, "devices.json");
    let (devices, etag) = read_device_list(transport, &devices_url)?;
    let scopes = super::scopes::read(settings);

    let mut remotes = Vec::new();
    for other in devices
        .devices
        .iter()
        .filter(|id| id.as_str() != device_id)
    {
        let url = join_url(root, &format!("devices/{other}.json.gz"));
        if let Some(object) = transport.get(&url).map_err(SyncError::from)? {
            let mut snapshot = decode_snapshot(&object.bytes)?;
            super::snapshot::validate_snapshot(&snapshot)?;
            // D7：本机未启用的范围直接忽略，既不合并不落地，也不当成删除
            strip_out_of_scope(&mut snapshot, scopes);
            remotes.push(snapshot);
        }
    }

    // 网络已读完，再持有写事务读取本地并合并落地。分开读写会把两者之间的
    // 任务编辑或打卡写入覆盖回旧快照；IMMEDIATE 同时保护 Android 的其他连接。
    let (merged, stats, applied) = db.with_writer(|conn| {
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let local = super::snapshot::export_with(&tx, device_id, settings)
            .map_err(|error| error.to_string())?;
        let empty_base = empty_like(&local);
        let base_ref = base.unwrap_or(&empty_base);
        let (merged, stats) = merge_snapshots(base_ref, &local, &remotes)
            .map_err(|error| error.to_string())?;
        let applied = super::snapshot::apply_with(&tx, &merged)
            .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok((merged, stats, applied))
    }).map_err(SyncError::Db)?;
    if let Some(store) = settings {
        apply_settings(store, &merged.settings);
    }

    // 只有内容真的变化时才上传：自动同步很频繁，无变化重复 PUT 既浪费额度
    // 也会让服务器产生大量无意义的版本。
    let own_url = join_url(root, &format!("devices/{device_id}.json.gz"));
    let merged_bytes = encode_snapshot(&merged)?;
    let previous = transport.get(&own_url).map_err(SyncError::from)?;
    let changed = previous
        .as_ref()
        .and_then(|object| decode_snapshot(&object.bytes).ok())
        .map(|previous| snapshot_content(&previous) != snapshot_content(&merged))
        .unwrap_or(true);
    if changed {
        // 先把上一版自己的文件存一份，再覆盖；失败不影响本次同步
        if let Some(object) = &previous {
            let backup_url = join_url(root, &format!("backups/{device_id}.json.gz"));
            let _ = transport.put(&backup_url, &object.bytes, None);
        }
        transport
            .put(&own_url, &merged_bytes, None)
            .map_err(SyncError::from)?;
    }

    let device_count = register_device(transport, &devices_url, device_id, devices, etag)?;

    Ok(SyncOutcome {
        merged,
        stats,
        applied,
        devices: device_count,
    })
}

/// 导出时间、本地自增 ID 和行顺序不代表业务内容发生变化。
fn snapshot_content(snapshot: &SyncSnapshot) -> serde_json::Value {
    let mut content = serde_json::to_value(snapshot).expect("快照序列化不会失败");
    content.as_object_mut().unwrap().remove("exported_at");
    for rows in content["tables"].as_object_mut().unwrap().values_mut() {
        let rows = rows.as_array_mut().unwrap();
        for row in rows.iter_mut() {
            if let Some(fields) = row.as_object_mut() {
                fields.remove("id");
            }
        }
        rows.sort_by_cached_key(serde_json::Value::to_string);
    }
    content
}

fn register_device(
    transport: &dyn SyncTransport,
    url: &str,
    device_id: &str,
    mut devices: DeviceList,
    mut etag: Option<String>,
) -> Result<usize, SyncError> {
    for attempt in 0..3 {
        if devices.devices.iter().any(|id| id == device_id) {
            return Ok(devices.devices.len());
        }
        let condition = etag.as_deref().ok_or_else(|| {
            TransportError::Protocol("设备列表缺少 ETag，无法安全登记新设备".into())
        })?;
        devices.devices.push(device_id.to_string());
        match transport.put(url, &serde_json::to_vec(&devices)?, Some(condition)) {
            Ok(_) => return Ok(devices.devices.len()),
            Err(TransportError::PreconditionFailed) if attempt < 2 => {
                (devices, etag) = read_device_list(transport, url)?;
            }
            Err(error) => return Err(error.into()),
        }
    }
    unreachable!("最后一次写入会返回结果")
}

fn read_device_list(
    transport: &dyn SyncTransport,
    url: &str,
) -> Result<(DeviceList, Option<String>), SyncError> {
    match transport.get(url).map_err(SyncError::from)? {
        Some(object) => {
            let list = serde_json::from_slice(&object.bytes)?;
            Ok((list, object.etag))
        }
        None => Ok((DeviceList::default(), Some(super::CREATE_ONLY.to_string()))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn 首次登记遇到另一设备先写时重读并保留它() {
        struct ConcurrentCreate(AtomicBool);
        impl SyncTransport for ConcurrentCreate {
            fn ensure_dir(&self, _: &str) -> Result<(), TransportError> {
                Ok(())
            }
            fn get(&self, _: &str) -> Result<Option<super::super::RemoteObject>, TransportError> {
                Ok(Some(super::super::RemoteObject {
                    bytes: br#"{"devices":["other"]}"#.to_vec(),
                    etag: Some("\"committed\"".into()),
                }))
            }
            fn put(&self, _: &str, bytes: &[u8], condition: Option<&str>) -> Result<Option<String>, TransportError> {
                if !self.0.swap(true, Ordering::SeqCst) {
                    assert_eq!(condition, Some(super::super::CREATE_ONLY));
                    return Err(TransportError::PreconditionFailed);
                }
                assert_eq!(condition, Some("\"committed\""));
                assert_eq!(serde_json::from_slice::<DeviceList>(bytes).unwrap().devices, ["other", "local"]);
                Ok(Some("\"updated\"".into()))
            }
        }

        let transport = ConcurrentCreate(AtomicBool::new(false));
        let count = register_device(
            &transport, "fake://root/devices.json", "local", DeviceList::default(), Some(super::super::CREATE_ONLY.to_string()),
        ).unwrap();
        assert_eq!(count, 2);
    }
}

fn empty_like(local: &SyncSnapshot) -> SyncSnapshot {
    SyncSnapshot {
        format: FORMAT_VERSION,
        schema: local.schema,
        device_id: local.device_id.clone(),
        exported_at: 0,
        tables: SyncTables::default(),
        settings: Default::default(),
    }
}

/// 把本机未启用范围的表清空。
///
/// 快照缺表 **不等于删除**：清空后合并结果里这几张表为空，落地时不会 upsert，
/// 也就不会碰到本机已有数据；同理也不会把「关闭范围」传播成对端的删除。
fn strip_out_of_scope(snapshot: &mut SyncSnapshot, scopes: super::SyncScopes) {
    if !scopes.core {
        let tables = &mut snapshot.tables;
        tables.task.clear();
        tables.capture_rule.clear();
        tables.custom_source.clear();
        tables.daily_record.clear();
        tables.metric.clear();
        tables.metric_meta.clear();
        tables.dashboard_tab.clear();
        tables.dashboard_card.clear();
        tables.workflow_job.clear();
        tables.sync_tombstone.clear();
        snapshot.settings.clear();
    }
    if !scopes.plugin_config {
        snapshot.tables.plugin_instance.clear();
        snapshot.tables.plugin_credential.clear();
        snapshot.tables.plugin_credential_hint.clear();
    }
    if !scopes.plugin_data {
        snapshot.tables.plugin_raw_record.clear();
        snapshot.tables.plugin_metric_query.clear();
    }
    if !scopes.plugin_datasets {
        snapshot.tables.plugin_dataset.clear();
    }
}
