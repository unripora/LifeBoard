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
    apply_settings, apply_snapshot, decode_snapshot, encode_snapshot, export_snapshot,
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
    let (mut devices, etag) = read_device_list(transport, &devices_url)?;

    let mut remotes = Vec::new();
    for other in devices
        .devices
        .iter()
        .filter(|id| id.as_str() != device_id)
    {
        let url = join_url(root, &format!("devices/{other}.json.gz"));
        if let Some(object) = transport.get(&url).map_err(SyncError::from)? {
            remotes.push(decode_snapshot(&object.bytes)?);
        }
    }

    let local = export_snapshot(db, device_id, settings)?;
    let empty_base = empty_like(&local);
    let base_ref = base.unwrap_or(&empty_base);
    let (merged, stats) = merge_snapshots(base_ref, &local, &remotes)?;

    let applied = apply_snapshot(db, &merged)?;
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
        .map(|object| object.bytes != merged_bytes)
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

    // 设备列表用条件写；撞 412 说明另一台设备刚加进来，重读合并后再写一次
    if !devices.devices.iter().any(|id| id == device_id) {
        devices.devices.push(device_id.to_string());
    }
    match transport.put(&devices_url, &serde_json::to_vec(&devices)?, etag.as_deref()) {
        Ok(_) => {}
        Err(TransportError::PreconditionFailed) => {
            let (latest, latest_etag) = read_device_list(transport, &devices_url)?;
            let mut merged_list = latest;
            for id in devices.devices {
                if !merged_list.devices.iter().any(|existing| existing == &id) {
                    merged_list.devices.push(id);
                }
            }
            transport
                .put(
                    &devices_url,
                    &serde_json::to_vec(&merged_list)?,
                    latest_etag.as_deref(),
                )
                .map_err(SyncError::from)?;
            devices = merged_list;
        }
        Err(error) => return Err(SyncError::from(error)),
    }

    Ok(SyncOutcome {
        merged,
        stats,
        applied,
        devices: devices.devices.len(),
    })
}

fn read_device_list(
    transport: &dyn SyncTransport,
    url: &str,
) -> Result<(DeviceList, Option<String>), SyncError> {
    match transport.get(url).map_err(SyncError::from)? {
        Some(object) => {
            let list = serde_json::from_slice(&object.bytes).unwrap_or_default();
            Ok((list, object.etag))
        }
        None => Ok((DeviceList::default(), None)),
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
