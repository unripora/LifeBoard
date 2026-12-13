//! 插件仓库：扫描、安装、信任、卸载（实现核心 `PluginHost`）。
//!
//! 与 Kotlin `DesktopPluginRepository` 对齐：全量重扫的结果缓存一份，
//! 只在安装/信任/卸载/手动刷新时重建；安装不等于信任，覆盖安装必须重新确认。

use super::trust::{self, TrustVerdict};
use super::{package_info_of, LoadedPlugin, PluginRegistry, StagedConflict};
use crate::platform::files;
use lifeboard_core::platform::plugin::{
    PendingPlugin, PluginHost, PluginInstallResult, PluginInstanceInfo, PluginSummary,
};
use lifeboard_core::plugins::capabilities;
use lifeboard_core::plugins::package;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// 冲突安装的暂存目录。
fn staging_dir() -> PathBuf {
    let dir = files::lifeboard_dir().join("staging");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn stem(archive_name: &str) -> String {
    archive_name
        .rsplit_once('.')
        .map(|(name, _)| name.to_string())
        .unwrap_or_else(|| archive_name.to_string())
}

impl PluginRegistry {
    /// 全量重扫：已信任进 installed，未信任进 pending，读包失败进 broken。
    pub fn refresh(&self) -> Vec<LoadedPlugin> {
        let trust_state = self.trust().load();
        let revoked = self.lock_state().revoked.clone();

        let mut installed = Vec::new();
        let mut pending = Vec::new();
        let mut broken = Vec::new();

        for archive_name in files::list_archives(files::JS_SUFFIX) {
            let loaded = files::archive_path(&archive_name).and_then(|path| package::load(&path));
            let package = match loaded {
                Ok(package) => package,
                Err(reason) => {
                    broken.push(PendingPlugin {
                        archive_name: archive_name.clone(),
                        package_name: stem(&archive_name),
                        version_name: String::new(),
                        unsigned: false,
                        reason,
                        signature_hashes: Vec::new(),
                    });
                    continue;
                }
            };
            // 能力协商：插件声明了本机没有的宿主能力，直接拒载并给出原因，
            // 而不是放行后在运行期以 undefined 报错。名单单一源在 core。
            let unmet = capabilities::unmet(
                &package.manifest.requires,
                &capabilities::DESKTOP_SUPPORTED,
            );
            if !unmet.is_empty() {
                broken.push(PendingPlugin {
                    archive_name: archive_name.clone(),
                    package_name: package.manifest.id.clone(),
                    version_name: package.manifest.version.clone(),
                    unsigned: false,
                    reason: capabilities::reject_reason(&package.manifest.requires, &unmet),
                    signature_hashes: Vec::new(),
                });
                continue;
            }
            let info = package_info_of(&package, archive_name.clone());
            let verdict = trust::evaluate(&info, &trust_state);
            let metrics = package.manifest.metrics.clone();
            let needs_login = !package.manifest.credential_spec.is_empty();
            let entry = LoadedPlugin {
                plugin_id: package.manifest.id.clone(),
                display_name: package.manifest.name.clone(),
                package_name: package.manifest.id.clone(),
                version_name: package.manifest.version.clone(),
                archive_name: archive_name.clone(),
                trusted: true,
                needs_login,
                metrics,
                package: Arc::new(package),
            };

            match verdict {
                TrustVerdict::Trusted => installed.push(entry),
                TrustVerdict::Untrusted if revoked.contains(&entry.package_name) => {
                    let mut stopped = entry;
                    stopped.trusted = false;
                    installed.push(stopped);
                }
                TrustVerdict::Untrusted => pending.push(PendingPlugin {
                    archive_name,
                    package_name: info.package_name,
                    version_name: info.version_name,
                    unsigned: false,
                    reason: "尚未信任此插件".to_string(),
                    signature_hashes: info.signature_hashes,
                }),
                TrustVerdict::Unsigned => pending.push(PendingPlugin {
                    archive_name,
                    package_name: info.package_name,
                    version_name: info.version_name,
                    unsigned: true,
                    reason: "插件包没有内容哈希，无法建立身份".to_string(),
                    signature_hashes: Vec::new(),
                }),
                TrustVerdict::Rejected(reason) => pending.push(PendingPlugin {
                    archive_name,
                    package_name: info.package_name,
                    version_name: info.version_name,
                    unsigned: false,
                    reason,
                    signature_hashes: info.signature_hashes,
                }),
            }
        }

        let mut state = self.lock_state();
        state.installed = installed.clone();
        state.pending = pending;
        state.broken = broken;
        state.initialized = true;
        drop(state);

        // 声明即元数据：`ctx.report` 需要 metric_meta 才知道量纲，先补齐
        for entry in &installed {
            self.register_metric_meta(entry);
        }
        installed
    }

    fn register_metric_meta(&self, entry: &LoadedPlugin) {
        let plugin_id = entry.plugin_id.clone();
        let now = chrono::Utc::now().timestamp_millis();
        let _ = self.db().with_writer(|conn| {
            for spec in &entry.metrics {
                let source = format!("PLUGIN_{plugin_id}:{}", spec.metric_key);
                let _ = conn.execute(
                    "INSERT OR REPLACE INTO metric_meta(sourceType, pluginId, metricKey, displayName, unit, bucket, updatedAt) \
                     VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        source.as_str(),
                        plugin_id.as_str(),
                        spec.metric_key.as_str(),
                        spec.display_name.as_str(),
                        spec.unit.as_str(),
                        spec.bucket.as_str(),
                        now,
                    ),
                );
            }
            Ok(())
        });
    }

    /// 安装一个 `.jsplugin` 包；安装不等于信任。
    pub fn install(&self, source: &str) -> PluginInstallResult {
        let path = Path::new(source);
        let name = path.file_name().and_then(|value| value.to_str()).unwrap_or("");
        if !name.to_ascii_lowercase().ends_with(files::JS_SUFFIX) {
            return PluginInstallResult::Failed {
                reason: format!("桌面端仅支持 {} 插件包", files::JS_SUFFIX),
            };
        }
        let bytes = match std::fs::read(path) {
            Ok(bytes) if !bytes.is_empty() => bytes,
            _ => {
                return PluginInstallResult::Failed {
                    reason: format!("无法读取所选文件：{name}"),
                }
            }
        };

        let staged = match stage(&bytes) {
            Some(staged) => staged,
            None => {
                return PluginInstallResult::Failed {
                    reason: "写入暂存文件失败，请检查存储空间".to_string(),
                }
            }
        };
        let package = match package::load(&staged) {
            Ok(package) => package,
            Err(reason) => {
                let _ = std::fs::remove_file(&staged);
                return PluginInstallResult::Failed { reason };
            }
        };
        if !package
            .modules
            .iter()
            .any(|(module, _)| module == &package.manifest.entry)
        {
            let _ = std::fs::remove_file(&staged);
            return PluginInstallResult::Failed {
                reason: format!("插件包缺少入口脚本 {}", package.manifest.entry),
            };
        }

        // manifest id 会拼成包文件名与解压目录名：分隔符、`..`、盘符一律拒绝
        if !files::is_safe_plugin_id(&package.manifest.id) {
            let _ = std::fs::remove_file(&staged);
            return PluginInstallResult::Failed {
                reason: format!("manifest id 非法：\"{}\"", package.manifest.id),
            };
        }
        let target_name = format!("{}{}", package.manifest.id, files::JS_SUFFIX);
        let target = match files::archive_path(&target_name) {
            Ok(target) => target,
            Err(reason) => {
                let _ = std::fs::remove_file(&staged);
                return PluginInstallResult::Failed { reason };
            }
        };
        if target.is_file() {
            if let Ok(existing) = package::load(&target) {
                // 运行租约：任务没结束就覆盖安装会把正在跑的插件代码抽走
                if task_running(&package.manifest.id) {
                    let _ = std::fs::remove_file(&staged);
                    return PluginInstallResult::Failed {
                        reason: "插件正在执行后台任务，请等任务结束或先取消后再覆盖安装".to_string(),
                    };
                }
                self.set_staged(Some(StagedConflict {
                    path: staged,
                    target_name: target_name.clone(),
                }));
                return PluginInstallResult::Conflict {
                    package_name: package.manifest.id.clone(),
                    incoming_version_name: package.manifest.version.clone(),
                    existing_version_name: existing.manifest.version.clone(),
                };
            }
            // 旧包自身都读不出来，直接按全新安装处理
        }

        match commit(&staged, &target_name) {
            true => {
                self.refresh();
                PluginInstallResult::Installed {
                    package_name: package.manifest.id.clone(),
                    version_name: package.manifest.version.clone(),
                }
            }
            false => PluginInstallResult::Failed {
                reason: "写入插件目录失败，请检查存储空间".to_string(),
            },
        }
    }

    /// 确认覆盖：重新解析暂存文件再落盘（确认期间包可能被换掉）。
    pub fn confirm_overwrite(&self) -> bool {
        let Some(staged) = self.take_staged() else {
            return false;
        };
        if !staged.path.is_file() {
            return false;
        }
        // 确认阶段要重放安装时的全部校验：暂存文件在「等用户点确认」期间可能被
        // 换掉，只核 id 会让一个入口脚本缺失的包落盘，之后运行时永远起不来。
        let plugin_id = match package::load(&staged.path) {
            Ok(package)
                if files::is_safe_plugin_id(&package.manifest.id)
                    && package
                        .modules
                        .iter()
                        .any(|(module, _)| module == &package.manifest.entry) =>
            {
                package.manifest.id
            }
            _ => {
                let _ = std::fs::remove_file(&staged.path);
                return false;
            }
        };
        if task_running(&plugin_id) {
            // 放回暂存：任务结束后用户可再次确认，而不是丢掉已上传的包
            self.set_staged(Some(staged));
            return false;
        }
        let target_name = format!("{plugin_id}{}", files::JS_SUFFIX);
        let _ = staged.target_name;
        let ok = commit(&staged.path, &target_name);
        if ok {
            // 覆盖后旧运行时仍在跑旧代码：停掉，下次调用按新包重建
            self.drop_worker(&plugin_id);
            self.refresh();
        }
        ok
    }

    pub fn discard_staged(&self) {
        if let Some(staged) = self.take_staged() {
            let _ = std::fs::remove_file(staged.path);
        }
    }

    /// 信任一个包：记录身份与已安装版本，随后重新扫描。
    pub fn trust_package(&self, package_name: &str, _signature_hashes: &[String]) -> bool {
        let state = self.lock_state();
        let archive = state
            .pending
            .iter()
            .map(|item| (&item.package_name, &item.archive_name))
            .chain(
                state
                    .installed
                    .iter()
                    .map(|item| (&item.package_name, &item.archive_name)),
            )
            .find(|(name, _)| *name == package_name)
            .map(|(_, archive)| archive.clone());
        drop(state);
        let Some(archive) = archive else {
            return false;
        };
        let Ok(package) = files::archive_path(&archive).and_then(|path| package::load(&path)) else {
            return false;
        };
        let info = package_info_of(&package, archive);
        self.trust().trust(&info);
        self.trust().record_installed(&info);
        self.lock_state().revoked.remove(&info.package_name);
        self.refresh();
        true
    }

    /// 撤销信任：只停用，不删包、不删数据；但登录态（Cookie）必须立即丢弃。
    pub fn revoke_trust(&self, plugin_id: &str) -> bool {
        if task_running(plugin_id) {
            return false;
        }
        let Some(entry) = self.find(plugin_id) else {
            return false;
        };
        self.trust().revoke_package(&entry.package_name);
        self.trust().forget_installed(&entry.package_name);
        self.lock_state().revoked.insert(entry.package_name.clone());
        self.cookies().clear(plugin_id);
        self.drop_worker(plugin_id);
        self.refresh();
        true
    }

    /// 卸载：删包、撤销信任；`clear_data` 时连同数据一起清掉。
    pub fn uninstall(&self, plugin_id: &str, clear_data: bool) -> bool {
        if task_running(plugin_id) {
            return false;
        }
        let Some(entry) = self.find(plugin_id) else {
            return false;
        };
        self.drop_worker(plugin_id);
        self.cookies().clear(plugin_id);
        files::delete_archive(&entry.archive_name);
        if let Ok(dir) = files::archive_dir(&entry.archive_name) {
            files::delete_dir(&dir);
        }
        self.trust().revoke_package(&entry.package_name);
        self.trust().forget_installed(&entry.package_name);
        self.lock_state().revoked.remove(&entry.package_name);
        if clear_data {
            self.purge(&entry);
        }
        self.refresh();
        true
    }

    /// 清空插件数据但保留包与信任关系。
    pub fn clear_plugin_data(&self, plugin_id: &str) -> bool {
        if task_running(plugin_id) {
            return false;
        }
        let Some(entry) = self.find(plugin_id) else {
            return false;
        };
        self.purge(&entry);
        true
    }

    /// 删除一个还没信任（或加载失败）的包。
    ///
    /// `archive_name` 来自页面，必须是当前盘面 pending/broken 列表里的条目，
    /// 否则拒绝：不在列表里的名字一律不拼路径、不删任何东西。
    pub fn uninstall_pending(&self, archive_name: &str) -> bool {
        let listed = self
            .pending()
            .iter()
            .chain(self.broken().iter())
            .any(|item| item.archive_name == archive_name);
        if !listed {
            return false;
        }
        let Ok(dir) = files::archive_dir(archive_name) else {
            return false;
        };
        let removed = files::delete_archive(archive_name);
        files::delete_dir(&dir);
        self.refresh();
        removed
    }

    fn purge(&self, entry: &LoadedPlugin) {
        let plugin_id = entry.plugin_id.clone();
        // 登录态属于插件数据：清数据（含卸载时 clear_data）后不能还带着旧 Cookie
        self.cookies().clear(&plugin_id);
        let keys = entry.metric_keys();
        let result = self.db().with_writer(|conn| {
            for key in &keys {
                let source = format!("PLUGIN_{plugin_id}:{key}");
                let _ = conn.execute("DELETE FROM metric WHERE sourceType = ?", [&source]);
                let _ = conn.execute("DELETE FROM source_health WHERE sourceType = ?", [&source]);
            }
            for table in [
                "metric_meta",
                "plugin_credential",
                "plugin_raw_record",
                "plugin_metric_query",
            ] {
                let sql = format!("DELETE FROM {table} WHERE pluginId = ?");
                let _ = conn.execute(&sql, [&plugin_id]);
            }
            // 数据集级联：provider 侧记录与游标、consumer/provider 两侧授权
            for table in ["plugin_dataset", "plugin_dataset_state"] {
                let sql = format!("DELETE FROM {table} WHERE providerPluginId = ?");
                let _ = conn.execute(&sql, [&plugin_id]);
            }
            let _ = conn.execute(
                "DELETE FROM plugin_dataset_grant WHERE consumerPluginId = ? OR providerPluginId = ?",
                [&plugin_id, &plugin_id],
            );
            Ok(())
        });
        if let Err(error) = result {
            eprintln!("[plugin] 清除插件数据失败：{plugin_id}：{error}");
        }
        if let Ok(dir) = self.data_dir(&plugin_id) {
            files::delete_dir(&dir);
        }
    }
}

/// 写入暂存文件；每次用新名字，避免上一次残留被当成这次输入。
fn stage(bytes: &[u8]) -> Option<PathBuf> {
    let dir = staging_dir();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let path = dir.join(format!("js_import_{}_{stamp}.tmp", std::process::id()));
    std::fs::write(&path, bytes).ok()?;
    Some(path)
}

/// 原子落盘：先写临时文件再改名，成功后冻结成只读。
fn commit(staged: &Path, target_name: &str) -> bool {
    let dir = files::plugins_root();
    let target = dir.join(target_name);
    let temp = dir.join(format!("{target_name}.part"));
    let ok = std::fs::copy(staged, &temp).is_ok()
        && {
            if target.exists() {
                files::clear_readonly(&target);
                let _ = std::fs::remove_file(&target);
            }
            std::fs::rename(&temp, &target).is_ok()
        };
    if !ok {
        let _ = std::fs::remove_file(&temp);
    } else if let Ok(metadata) = std::fs::metadata(&target) {
        let mut permissions = metadata.permissions();
        permissions.set_readonly(true);
        let _ = std::fs::set_permissions(&target, permissions);
    }
    let _ = std::fs::remove_file(staged);
    ok
}

/// 核心 `PluginHost` 的桌面实现（薄包装，状态都在 [`PluginRegistry`]）。
/// 该插件是否有运行中的后台任务（运行租约）。
fn task_running(plugin_id: &str) -> bool {
    lifeboard_core::services::plugin_task::is_plugin_running(plugin_id)
}

pub struct PluginRepository {
    registry: Arc<PluginRegistry>,
}

impl PluginRepository {
    pub fn new(registry: Arc<PluginRegistry>) -> Self {
        Self { registry }
    }
}

impl PluginHost for PluginRepository {
    fn engine_available(&self) -> bool {
        true
    }

    fn refresh(&self) -> Vec<PluginSummary> {
        self.registry
            .refresh()
            .iter()
            .map(LoadedPlugin::summary)
            .collect()
    }

    fn pending(&self) -> Vec<PendingPlugin> {
        self.registry.pending()
    }

    fn broken(&self) -> Vec<PendingPlugin> {
        self.registry.broken()
    }

    fn install(&self, path: &str) -> PluginInstallResult {
        self.registry.install(path)
    }

    fn confirm_overwrite(&self, _package_name: &str) -> bool {
        self.registry.confirm_overwrite()
    }

    fn discard_staged(&self) {
        self.registry.discard_staged();
    }

    fn trust(&self, package_name: &str, signature_hashes: &[String]) -> bool {
        self.registry.trust_package(package_name, signature_hashes)
    }

    fn revoke_trust(&self, plugin_id: &str) -> bool {
        self.registry.revoke_trust(plugin_id)
    }

    fn uninstall(&self, plugin_id: &str, clear_data: bool) -> bool {
        self.registry.uninstall(plugin_id, clear_data)
    }

    fn clear_plugin_data(&self, plugin_id: &str) -> bool {
        self.registry.clear_plugin_data(plugin_id)
    }

    fn uninstall_pending(&self, archive_name: &str) -> bool {
        self.registry.uninstall_pending(archive_name)
    }

    fn instances(&self, plugin_id: &str) -> Vec<PluginInstanceInfo> {
        self.registry.instances(plugin_id)
    }

    fn create_instance(&self, plugin_id: &str, label: &str) -> Option<PluginInstanceInfo> {
        self.registry.create_instance(plugin_id, label)
    }

    fn rename_instance(&self, plugin_id: &str, instance_id: &str, label: &str) -> bool {
        self.registry.rename_instance(plugin_id, instance_id, label)
    }

    fn delete_instance(&self, plugin_id: &str, instance_id: &str) -> bool {
        self.registry.delete_instance(plugin_id, instance_id)
    }
}

