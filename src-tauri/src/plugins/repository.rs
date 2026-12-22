//! 插件仓库：扫描、安装、信任、卸载（实现核心 `PluginHost`）。
//!
//! 与 Kotlin `DesktopPluginRepository` 对齐：全量重扫的结果缓存一份，
//! 只在安装/信任/卸载/手动刷新时重建；安装不等于信任，覆盖安装必须重新确认。

use super::{package_info_of, LoadedPlugin, PluginRegistry, StagedConflict};
use crate::platform::{files, plugin_store};
use lifeboard_core::db::plugin_package::{
    self, PluginPackageVersionRow, TRUST_BROKEN, TRUST_TRUSTED, TRUST_UNTRUSTED,
};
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

fn archive_name_of(plugin_id: &str) -> String {
    format!("{plugin_id}{}", files::JS_SUFFIX)
}

/// 用 DB 缓存的 `manifest_json` 重建元数据包（不读 ZIP，`modules` 为空）。
///
/// 仅供列表/详情展示；真正执行前由 [`PluginRegistry::load_verified_package`]
/// 从磁盘读完整包并复核三哈希。
fn metadata_package(version: &PluginPackageVersionRow) -> Result<package::PluginPackage, String> {
    let manifest = package::PluginManifest::parse(&version.manifest_json)?;
    Ok(package::PluginPackage {
        manifest,
        modules: Vec::new(),
        content_hash: version.content_hash.to_lowercase(),
        manifest_digest: version.manifest_digest.clone(),
        manifest_json: version.manifest_json.clone(),
        logo_data_uri: if version.logo_data_uri.is_empty() {
            None
        } else {
            Some(version.logo_data_uri.clone())
        },
    })
}

fn pending_from_version(
    archive_name: String,
    plugin_id: &str,
    version: &PluginPackageVersionRow,
    reason: &str,
) -> PendingPlugin {
    let signature = version.content_hash.to_uppercase();
    PendingPlugin {
        archive_name,
        package_name: plugin_id.to_string(),
        version_name: version.version_name.clone(),
        unsigned: signature.is_empty(),
        reason: reason.to_string(),
        signature_hashes: if signature.is_empty() {
            Vec::new()
        } else {
            vec![signature]
        },
    }
}

impl PluginRegistry {
    /// 把包字节复制到内容寻址目录并写入 pending 版本行（不自动信任）。
    fn record_pending_package(&self, bytes: &[u8], package: &package::PluginPackage) {
        let blob_hash = plugin_store::sha256_hex(bytes);
        if let Err(error) = plugin_store::store_blob_bytes(&blob_hash, bytes) {
            crate::log_error(&format!(
                "plugin_package: 复制内容寻址包失败 {}：{error}",
                package.manifest.id
            ));
            return;
        }
        let now = plugin_package::now_millis();
        let version = PluginPackageVersionRow {
            plugin_id: package.manifest.id.clone(),
            blob_hash,
            content_hash: package.content_hash.to_uppercase(),
            manifest_digest: package.manifest_digest.clone(),
            version_name: package.manifest.version.clone(),
            version_code: package.manifest.version_code,
            manifest_json: package.manifest_json.clone(),
            logo_data_uri: package.logo_data_uri.clone().unwrap_or_default(),
            manifest_parser_version: 1,
            size_bytes: bytes.len() as i64,
            installed_at: now,
            trusted_at: None,
            revoked_at: None,
        };
        if let Err(error) = plugin_package::mark_pending(self.db(), &version) {
            crate::log_error(&format!(
                "plugin_package: 写入 pending 失败 {}：{error}",
                package.manifest.id
            ));
        }
    }

    /// 全量盘点（DB 优先）：只读 `plugin_package*` 的 manifest 缓存，不打开 ZIP。
    pub fn refresh(&self) -> Vec<LoadedPlugin> {
        let revoked = self.lock_state().revoked.clone();

        let mut installed = Vec::new();
        let mut pending = Vec::new();
        let mut broken = Vec::new();

        let packages = match plugin_package::list_packages(self.db()) {
            Ok(packages) => packages,
            Err(error) => {
                crate::log_error(&format!("plugin_package: 读取插件清单失败：{error}"));
                Vec::new()
            }
        };

        for pkg in packages {
            let plugin_id = pkg.plugin_id.clone();
            let archive_name = archive_name_of(&plugin_id);
            let active_version = match pkg.active_hash.as_deref() {
                Some(hash) => plugin_package::load_version(self.db(), &plugin_id, hash)
                    .ok()
                    .flatten(),
                None => None,
            };
            let active_package = active_version
                .as_ref()
                .and_then(|version| metadata_package(version).ok());
            if pkg.trust_state == TRUST_BROKEN {
                broken.push(PendingPlugin {
                    archive_name: archive_name.clone(),
                    package_name: plugin_id.clone(),
                    version_name: active_version
                        .as_ref()
                        .map(|version| version.version_name.clone())
                        .unwrap_or_default(),
                    unsigned: false,
                    reason: "插件包缺失或损坏，请重新安装".to_string(),
                    signature_hashes: Vec::new(),
                });
            } else if pkg.active_hash.is_some() {
                match (active_version.as_ref(), active_package.as_ref()) {
                    (Some(_), Some(package)) => {
                        // 能力协商：插件声明了本机没有的宿主能力，直接拒载并给出原因，
                        // 而不是放行后在运行期以 undefined 报错。名单单一源在 core。
                        let unmet = capabilities::unmet(
                            &package.manifest.requires,
                            &capabilities::DESKTOP_SUPPORTED,
                        );
                        if !unmet.is_empty() {
                            broken.push(PendingPlugin {
                                archive_name: archive_name.clone(),
                                package_name: plugin_id.clone(),
                                version_name: package.manifest.version.clone(),
                                unsigned: false,
                                reason: capabilities::reject_reason(
                                    &package.manifest.requires,
                                    &unmet,
                                ),
                                signature_hashes: Vec::new(),
                            });
                        } else {
                            let trusted = pkg.trust_state == TRUST_TRUSTED
                                && !revoked.contains(&plugin_id);
                            installed.push(LoadedPlugin {
                                plugin_id: plugin_id.clone(),
                                display_name: package.manifest.name.clone(),
                                package_name: plugin_id.clone(),
                                version_name: package.manifest.version.clone(),
                                archive_name: archive_name.clone(),
                                trusted,
                                needs_login: !package.manifest.credential_spec.is_empty(),
                                metrics: package.manifest.metrics.clone(),
                                package: Arc::new(package.clone()),
                            });
                        }
                    }
                    _ => broken.push(PendingPlugin {
                        archive_name: archive_name.clone(),
                        package_name: plugin_id.clone(),
                        version_name: active_version
                            .as_ref()
                            .map(|version| version.version_name.clone())
                            .unwrap_or_default(),
                        unsigned: false,
                        reason: "插件元数据缓存缺失或损坏，请重新安装".to_string(),
                        signature_hashes: Vec::new(),
                    }),
                }
            }

            // pending 版本：待确认升级/新装，不自动信任。
            if let Some(pending_hash) = pkg.pending_hash.as_deref() {
                let version = plugin_package::load_version(self.db(), &plugin_id, pending_hash)
                    .ok()
                    .flatten();
                match version {
                    Some(version) if metadata_package(&version).is_ok() => {
                        let reason = if installed.iter().any(|entry| entry.plugin_id == plugin_id) {
                            "升级待确认"
                        } else {
                            "尚未信任此插件"
                        };
                        pending.push(pending_from_version(
                            archive_name.clone(),
                            &plugin_id,
                            &version,
                            reason,
                        ));
                    }
                    other => broken.push(PendingPlugin {
                        archive_name: archive_name.clone(),
                        package_name: plugin_id.clone(),
                        version_name: other
                            .map(|version| version.version_name)
                            .unwrap_or_default(),
                        unsigned: false,
                        reason: "待确认版本损坏，请重新安装".to_string(),
                        signature_hashes: Vec::new(),
                    }),
                }
            }

            // 既无 active 也无 pending：本会话撤销的停用项保留展示；
            // 迁移带来的未信任版本兜底进待信任。
            if pkg.active_hash.is_none() && pkg.pending_hash.is_none() {
                let versions =
                    plugin_package::list_versions(self.db(), &plugin_id).unwrap_or_default();
                if let Some(latest) = versions.first() {
                    if let Ok(package) = metadata_package(latest) {
                        if revoked.contains(&plugin_id) {
                            installed.push(LoadedPlugin {
                                plugin_id: plugin_id.clone(),
                                display_name: package.manifest.name.clone(),
                                package_name: plugin_id.clone(),
                                version_name: package.manifest.version.clone(),
                                archive_name: archive_name.clone(),
                                trusted: false,
                                needs_login: !package.manifest.credential_spec.is_empty(),
                                metrics: package.manifest.metrics.clone(),
                                package: Arc::new(package),
                            });
                        } else if pkg.trust_state != TRUST_UNTRUSTED {
                            pending.push(pending_from_version(
                                archive_name.clone(),
                                &plugin_id,
                                latest,
                                "尚未信任此插件",
                            ));
                        }
                    }
                }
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

    /// 运行时加载前复核：从磁盘读完整包，核对 DB active 指针与三哈希。
    ///
    /// DB 缓存只用于列表展示，不能作为执行授权；篡改磁盘包一律拒绝。
    pub(crate) fn load_verified_package(
        &self,
        entry: &LoadedPlugin,
    ) -> Result<Arc<package::PluginPackage>, String> {
        let pkg = plugin_package::load_package(self.db(), &entry.plugin_id)
            .map_err(|error| format!("读取插件记录失败：{error}"))?
            .ok_or_else(|| format!("插件 {} 缺少安装记录", entry.plugin_id))?;
        if pkg.trust_state != TRUST_TRUSTED {
            return Err(format!("插件 {} 未信任", entry.plugin_id));
        }
        let active_hash = pkg
            .active_hash
            .clone()
            .ok_or_else(|| format!("插件 {} 缺少可用版本", entry.plugin_id))?;
        let version = plugin_package::load_version(self.db(), &entry.plugin_id, &active_hash)
            .map_err(|error| format!("读取插件版本失败：{error}"))?
            .ok_or_else(|| format!("插件 {} 版本记录缺失", entry.plugin_id))?;
        // blob 优先；旧 `js-plugins/<pluginId>.jsplugin` 作为兼容回落。
        let blob_path = plugin_store::package_path(&active_hash).ok();
        let legacy_path = files::archive_path(&entry.archive_name).ok();
        let Some(path) = blob_path
            .filter(|path| path.is_file())
            .or_else(|| legacy_path.filter(|path| path.is_file()))
        else {
            return Err(format!("插件 {} 包文件缺失，请重新安装", entry.plugin_id));
        };
        let bytes = std::fs::read(&path)
            .map_err(|error| format!("读取插件包失败（{}）：{error}", path.display()))?;
        if plugin_store::sha256_hex(&bytes) != active_hash.to_ascii_lowercase() {
            return Err(format!(
                "插件 {} 包文件已变化，请重新确认信任",
                entry.plugin_id
            ));
        }
        let package = package::load(&path)?;
        if !package
            .content_hash
            .eq_ignore_ascii_case(&version.content_hash)
            || !package
                .manifest_digest
                .eq_ignore_ascii_case(&version.manifest_digest)
        {
            return Err(format!(
                "插件 {} 包内容已变化，请重新确认信任",
                entry.plugin_id
            ));
        }
        Ok(Arc::new(package))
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
        // 冲突判定 DB 优先：迁移后的插件可能不在旧 js-plugins 目录里。
        let db_package = plugin_package::load_package(self.db(), &package.manifest.id)
            .ok()
            .flatten();
        if let Some(row) = &db_package {
            if row.highest_version_code > 0
                && package.manifest.version_code < row.highest_version_code
            {
                let _ = std::fs::remove_file(&staged);
                return PluginInstallResult::Failed {
                    reason: format!(
                        "版本号 {} 低于已安装的 {}，拒绝降级安装",
                        package.manifest.version_code, row.highest_version_code
                    ),
                };
            }
        }
        let db_existing = db_package.and_then(|row| {
            row.active_hash
                .or(row.pending_hash)
                .and_then(|hash| {
                    plugin_package::load_version(self.db(), &package.manifest.id, &hash)
                        .ok()
                        .flatten()
                })
                .map(|version| version.version_name)
        });
        let existing_version = db_existing.or_else(|| {
            target
                .is_file()
                .then(|| package::load(&target).ok().map(|item| item.manifest.version))
                .flatten()
        });
        if let Some(existing) = existing_version {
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
                existing_version_name: existing,
            };
        }

        match commit(&staged, &target_name) {
            true => {
                self.record_pending_package(&bytes, &package);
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
        let package = match package::load(&staged.path) {
            Ok(package)
                if files::is_safe_plugin_id(&package.manifest.id)
                    && package
                        .modules
                        .iter()
                        .any(|(module, _)| module == &package.manifest.entry) =>
            {
                package
            }
            _ => {
                let _ = std::fs::remove_file(&staged.path);
                return false;
            }
        };
        let plugin_id = package.manifest.id.clone();
        if task_running(&plugin_id) {
            // 放回暂存：任务结束后用户可再次确认，而不是丢掉已上传的包
            self.set_staged(Some(staged));
            return false;
        }
        let bytes = std::fs::read(&staged.path).unwrap_or_default();
        let target_name = format!("{plugin_id}{}", files::JS_SUFFIX);
        let _ = staged.target_name;
        let ok = commit(&staged.path, &target_name);
        if ok {
            if !bytes.is_empty() {
                self.record_pending_package(&bytes, &package);
            }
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

    /// 信任一个包：核对磁盘 blob 与版本记录一致后切 active 并盘点。
    pub fn trust_package(&self, package_name: &str, _signature_hashes: &[String]) -> bool {
        let Ok(Some(pkg)) = plugin_package::load_package(self.db(), package_name) else {
            return false;
        };
        let target_hash = if let Some(hash) = pkg.pending_hash.clone() {
            hash
        } else if let Some(active) = pkg.active_hash.clone() {
            if pkg.trust_state == TRUST_TRUSTED {
                return true;
            }
            active
        } else {
            match plugin_package::list_versions(self.db(), package_name)
                .ok()
                .and_then(|versions| versions.into_iter().next())
            {
                Some(version) => version.blob_hash,
                None => return false,
            }
        };
        let Ok(Some(version)) =
            plugin_package::load_version(self.db(), package_name, &target_hash)
        else {
            return false;
        };
        // 待信任 blob 必须实际存在且与版本记录一致，避免信任坏包/被删包
        let blob_path = plugin_store::package_path(&target_hash).ok();
        let legacy_path = files::archive_path(&archive_name_of(package_name)).ok();
        let Some(path) = blob_path
            .filter(|path| path.is_file())
            .or_else(|| legacy_path.filter(|path| path.is_file()))
        else {
            return false;
        };
        let Ok(bytes) = std::fs::read(&path) else {
            return false;
        };
        if plugin_store::sha256_hex(&bytes) != target_hash.to_ascii_lowercase() {
            return false;
        }
        let Ok(package) = package::load(&path) else {
            return false;
        };
        if !package
            .content_hash
            .eq_ignore_ascii_case(&version.content_hash)
            || !package
                .manifest_digest
                .eq_ignore_ascii_case(&version.manifest_digest)
        {
            return false;
        }
        if plugin_package::trust_pending(self.db(), package_name, &target_hash).is_err() {
            return false;
        }
        let info = package_info_of(&package, archive_name_of(package_name));
        // 过渡期继续双写旧 trust 键，便于回退与旧组件读取
        self.trust().trust(&info);
        self.trust().record_installed(&info);
        self.lock_state().revoked.remove(package_name);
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
        let _ = plugin_package::revoke_trust(self.db(), plugin_id);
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
        let _ = plugin_package::delete_versions(self.db(), &entry.plugin_id);
        let _ = plugin_package::delete_package(self.db(), &entry.plugin_id);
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
        let candidate_id = files::archive_path(archive_name)
            .ok()
            .and_then(|path| package::load(&path).ok())
            .map(|package| package.manifest.id)
            .unwrap_or_else(|| stem(archive_name));
        if let Ok(Some(pkg)) = plugin_package::load_package(self.db(), &candidate_id) {
            if pkg.trust_state != plugin_package::TRUST_TRUSTED {
                let _ = plugin_package::delete_versions(self.db(), &candidate_id);
                let _ = plugin_package::delete_package(self.db(), &candidate_id);
            }
        }
        let removed = files::delete_archive(archive_name);
        files::delete_dir(&dir);
        self.refresh();
        removed
    }

    fn purge(&self, entry: &LoadedPlugin) {
        let plugin_id = entry.plugin_id.clone();
        // 浏览器 profile 目录按实例哈希命名，必须在删实例记录之前收集
        let instances = self.instances(&plugin_id);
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
                "plugin_credential_hint",
                "plugin_instance",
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
        // 沉浸页 WebView2 profile（`~/.lifeboard/surface-browser/<hash>`）
        let base = files::lifeboard_dir();
        for instance in instances {
            let profile =
                crate::surface_network::browser_profile_dir(&base, &plugin_id, &instance.instance_id);
            files::delete_dir(&profile);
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

    /// 详情页单插件查询：直接读注册表快照，不触发全量盘点。
    fn find(&self, plugin_id: &str) -> Option<PluginSummary> {
        self.registry.find(plugin_id).map(|loaded| loaded.summary())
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

