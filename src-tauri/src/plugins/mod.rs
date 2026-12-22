//! 桌面插件宿主（Phase 8.6 阶段 B）。
//!
//! 本模块只做「把核心已有的插件编排接到 Windows 桌面能力上」：
//! - [`repository`]：扫描/安装/信任/卸载，实现核心 `PluginHost`；
//! - [`worker`]：每插件一条线程持有 `PluginRuntime`（JS 引擎单线程亲和）；
//! - [`context`]：实现 `CtxBackend`（凭据、文件、指标、原始记录、通知）；
//! - [`http`]：实现 `AsyncHost`（白名单、Cookie、固定 CA）；
//! - [`ws`]：实现 `ctx.ws.*` / `ctx.live.*`（WebSocket 长连接与实时订阅）；
//! - [`surface_channel`]：沉浸页通道（页面取数 / 取 Cookie），实现核心 `SurfaceChannel`；
//! - [`invoker`]：实现 `PluginInvoker` + `PluginDetailStore`；
//! - [`web`]、[`widgets`]：网页入口、受控网络与卡片。

pub mod context;
pub(crate) mod ech_net;
pub mod http;
mod http_codec;
pub(crate) mod http_doh;
pub(crate) mod http_profile;
pub mod invoker;
pub mod protocol;
pub mod proxy;
pub mod repository;
#[cfg(test)]
mod repository_tests;
pub mod session;
pub mod skin;
pub mod surface_channel;
pub mod trust;
pub mod web;
pub mod widgets;
pub mod worker;
pub mod ws;

use crate::platform::files;
use lifeboard_core::db::Db;
use lifeboard_core::platform::plugin::{
    PendingPlugin, PluginActionInfo, PluginDatasetConsumptionSummary,
    PluginDatasetDeclarationSummary, PluginInstanceInfo, PluginInvoker, PluginScope, PluginSummary,
};
use lifeboard_core::platform::{SecretCodec, SettingsStore};
use lifeboard_core::plugins::lifecycle::PluginRuntimePolicy;
use lifeboard_core::plugins::package::{MetricSpec, PluginPackage};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::AppHandle;

use trust::PluginTrustStore;
use web::PluginCookieJars;
use worker::RuntimeWorker;

/// 一个可加载的已信任插件快照。
#[derive(Clone)]
pub struct LoadedPlugin {
    pub plugin_id: String,
    pub display_name: String,
    pub package_name: String,
    pub version_name: String,
    pub archive_name: String,
    pub trusted: bool,
    pub needs_login: bool,
    pub metrics: Vec<MetricSpec>,
    pub package: Arc<PluginPackage>,
}

impl LoadedPlugin {
    pub fn summary(&self) -> PluginSummary {
        PluginSummary {
            plugin_id: self.plugin_id.clone(),
            display_name: self.display_name.clone(),
            package_name: self.package_name.clone(),
            version_name: self.version_name.clone(),
            archive_name: self.archive_name.clone(),
            metric_count: self.metrics.len() as i64,
            trusted: self.trusted,
            signature_hashes: self.package_info().signature_hashes,
            needs_login: self.needs_login,
            datasets: self
                .package
                .manifest
                .datasets
                .iter()
                .map(|item| PluginDatasetDeclarationSummary {
                    key: item.key.clone(),
                    schema: item.schema,
                    display_name: item.display_name.clone(),
                })
                .collect(),
            consumes: self
                .package
                .manifest
                .consumes
                .iter()
                .map(|item| PluginDatasetConsumptionSummary {
                    provider: item.provider.clone(),
                    key: item.key.clone(),
                    schema: item.schema,
                })
                .collect(),
            actions: self
                .package
                .manifest
                .actions
                .iter()
                .map(|item| PluginActionInfo { id: item.id.clone(), name: item.name.clone() })
                .collect(),
            logo: self.package.logo_data_uri.clone(),
            surface_available: self.package.manifest.web_external.is_some()
                || self
                    .package
                    .manifest
                    .requires
                    .iter()
                    .any(|item| item == "contract.surfacePage.v1"),
        }
    }

    pub fn package_info(&self) -> trust::PackageInfo {
        package_info_of(&self.package, self.archive_name.clone())
    }

    pub fn metric_keys(&self) -> Vec<String> {
        self.metrics.iter().map(|item| item.metric_key.clone()).collect()
    }
}

/// 盘面快照。
#[derive(Default)]
pub struct RegistryState {
    pub installed: Vec<LoadedPlugin>,
    pub pending: Vec<PendingPlugin>,
    pub broken: Vec<PendingPlugin>,
    pub revoked: HashSet<String>,
    pub initialized: bool,
}

/// 一次冲突安装的暂存文件。
pub struct StagedConflict {
    pub path: PathBuf,
    pub target_name: String,
}

/// 桌面插件盘面：仓库、运行时缓存、信任与数据库共用一份。
pub struct PluginRegistry {
    db: Arc<Db>,
    secret: Arc<dyn SecretCodec>,
    settings: Arc<dyn SettingsStore>,
    trust: PluginTrustStore,
    state: Mutex<RegistryState>,
    workers: Mutex<HashMap<String, Arc<RuntimeWorker>>>,
    /// 任务专用运行时：按 `{scopeKey}#task#{taskId}` 隔离，任务结束即销毁。
    task_workers: Mutex<HashMap<String, Arc<RuntimeWorker>>>,
    staged: Mutex<Option<StagedConflict>>,
    sessions: Arc<session::SessionHub>,
    /// 按插件隔离的 Cookie 会话：网页入口与本地代理共用同一份。
    cookies: Arc<PluginCookieJars>,
    /// 插件调用器（装配后注入，弱引用避免 registry ↔ invoker 强循环）。
    ///
    /// `ctx.backfill` 需要它逐日调 `fetch`；由 `core_host` 在装配时把
    /// 同一个 `DesktopInvoker` 注册进来。
    invoker: Mutex<Option<std::sync::Weak<dyn PluginInvoker>>>,
    /// 自引用弱指针：数据集授权校验要按 provider 的**当前** manifest 重算声明摘要。
    this: std::sync::Weak<PluginRegistry>,
    /// 桌面应用句柄：沉浸页通道要按 label 找到 surface 窗口。
    app: Option<AppHandle>,
}

impl PluginRegistry {
    pub fn new(
        db: Arc<Db>,
        settings: Arc<dyn SettingsStore>,
        secret: Arc<dyn SecretCodec>,
        app: &AppHandle,
    ) -> Arc<Self> {
        Self::with_app(db, settings, secret, Some(app.clone()))
    }

    // 离线仓库测试不创建窗口，生产构造仍要求传入应用句柄。
    fn with_app(
        db: Arc<Db>, settings: Arc<dyn SettingsStore>, secret: Arc<dyn SecretCodec>, app: Option<AppHandle>,
    ) -> Arc<Self> {
        // 会话中心反过来要拿 registry 起插件线程，用 Weak 打断循环引用
        let trust = PluginTrustStore::new(settings.clone());
        Arc::new_cyclic(|weak| Self {
            db,
            secret,
            settings,
            trust,
            state: Mutex::new(RegistryState::default()),
            workers: Mutex::new(HashMap::new()),
            task_workers: Mutex::new(HashMap::new()),
            staged: Mutex::new(None),
            sessions: session::SessionHub::new(weak.clone()),
            cookies: Arc::new(PluginCookieJars::new()),
            invoker: Mutex::new(None),
            this: weak.clone(),
            // 直接持有句柄：AppHandle 是廉价克隆的引用，不会与 registry 形成环
            app,
        })
    }

    /// 装配插件调用器；重复调用以最后一次为准。
    pub fn set_invoker(&self, invoker: &Arc<dyn PluginInvoker>) {
        if let Ok(mut slot) = self.invoker.lock() {
            *slot = Some(Arc::downgrade(invoker));
        }
    }

    /// 供 `ctx.backfill` 使用的调用器；未装配时返回 `None`。
    pub fn invoker_arc(&self) -> Option<Arc<dyn PluginInvoker>> {
        self.invoker
            .lock()
            .ok()
            .and_then(|slot| slot.as_ref().and_then(|weak| weak.upgrade()))
    }

    /// 插件会话中心：详情页绑定求值与 `ctx.session.emit` 的落点。
    pub fn sessions(&self) -> Arc<session::SessionHub> {
        self.sessions.clone()
    }

    /// 宿主设置：skin 授权记录等需要与核心共享同一份设置存储。
    pub fn settings(&self) -> Arc<dyn SettingsStore> {
        self.settings.clone()
    }

    /// 插件 Cookie 会话：网页入口与本地代理共用同一份，按插件隔离。
    pub fn cookies(&self) -> Arc<PluginCookieJars> {
        self.cookies.clone()
    }

    pub fn db(&self) -> &Arc<Db> {
        &self.db
    }

    pub fn trust(&self) -> &PluginTrustStore {
        &self.trust
    }

    pub fn lock_state(&self) -> std::sync::MutexGuard<'_, RegistryState> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub fn set_staged(&self, staged: Option<StagedConflict>) {
        if let Ok(mut guard) = self.staged.lock() {
            *guard = staged;
        }
    }

    pub fn take_staged(&self) -> Option<StagedConflict> {
        self.staged
            .lock()
            .ok()
            .and_then(|mut guard| guard.take())
    }

    /// 已加载插件；首次访问自动扫描一次。
    pub fn installed(&self) -> Vec<LoadedPlugin> {
        if !self.lock_state().initialized {
            return self.refresh();
        }
        self.lock_state().installed.clone()
    }

    pub fn pending(&self) -> Vec<PendingPlugin> {
        if !self.lock_state().initialized {
            self.refresh();
        }
        self.lock_state().pending.clone()
    }

    pub fn broken(&self) -> Vec<PendingPlugin> {
        if !self.lock_state().initialized {
            self.refresh();
        }
        self.lock_state().broken.clone()
    }

    pub fn find(&self, plugin_id: &str) -> Option<LoadedPlugin> {
        self.installed()
            .into_iter()
            .find(|item| item.plugin_id == plugin_id)
    }

    /// 已加载且仍被信任的插件。
    ///
    /// 撤销信任后插件仍留在 `installed` 里供管理页展示，但网页入口与网络能力
    /// 不能继续使用它：这些路径一律走这里，管理路径继续用 [`Self::find`]。
    pub fn find_trusted(&self, plugin_id: &str) -> Option<LoadedPlugin> {
        self.installed()
            .into_iter()
            .find(|item| item.plugin_id == plugin_id && item.trusted)
    }

    /// 创建一个新的插件运行时（不写入缓存，由调用方决定生命周期）。
    fn spawn_worker(
        &self,
        scope: &PluginScope,
        entry: &LoadedPlugin,
    ) -> Result<Arc<RuntimeWorker>, String> {
        let plugin_id = scope.plugin_id.as_str();
        let collect_date = Arc::new(Mutex::new(String::new()));
        // HTTP 与 WS 共用同一份钉扎 CA：`trustCa` 装一次，两边都生效。
        let pinned_ca = Arc::new(Mutex::new(None));
        let ws_hub = ws::WsHub::new(plugin_id, pinned_ca.clone());
        // 列表里的 `entry.package` 只是 DB 元数据缓存（modules 为空）；
        // 真正执行前从磁盘读完整包并复核三哈希，DB 缓存不能作为执行授权。
        let package = self.load_verified_package(entry)?;
        let app_handle = self.app.clone().ok_or("缺少桌面应用句柄")?;
        let http_host = std::sync::Arc::new(http::ReqwestHost::new(
            package.clone(),
            pinned_ca,
            ws_hub.clone(),
            proxy::ProxyPolicy::new(self.settings.clone()),
        ));
        let surface: std::sync::Arc<dyn lifeboard_core::plugins::ctx::SurfaceChannel> =
            std::sync::Arc::new(surface_channel::DesktopSurfaceChannel::new(
                app_handle.clone(),
            ));
        let backend = Box::new(context::HostContext::new(
            self.db.clone(),
            self.secret.clone(),
            scope.clone(),
            collect_date.clone(),
            ws_hub.clone(),
            self.sessions.clone(),
            self.invoker_arc(),
            self.this.clone(),
            surface,
            http_host.clone(),
        ));
        let async_host = Box::new((*http_host).clone());
        let policy = PluginRuntimePolicy::declared(package.manifest.lifecycle);
        RuntimeWorker::start(
            package.clone(),
            backend,
            Some(async_host),
            policy,
            collect_date,
            Some(ws_hub),
        )
    }

    /// 取（必要时创建）某个插件实例的运行时。
    ///
    /// 运行槽位按 [`PluginScope`] 分区：同一插件包的两个账号实例各有一条
    /// JS 线程与一份上下文，互不串数据。命中缓存也要重新校验信任。
    pub fn worker_for(&self, scope: &PluginScope) -> Result<Arc<RuntimeWorker>, String> {
        let plugin_id = scope.plugin_id.as_str();
        let entry = self
            .find(plugin_id)
            .ok_or_else(|| format!("插件 {plugin_id} 未加载"))?;
        if !entry.trusted {
            self.drop_worker(plugin_id);
            return Err(format!("插件 {plugin_id} 已停止使用"));
        }
        let worker_key = scope.key();
        if let Some(existing) = self
            .workers
            .lock()
            .ok()
            .and_then(|guard| guard.get(&worker_key).cloned())
        {
            if !existing.is_poisoned() {
                return Ok(existing);
            }
            // 超时隔离：只有确认旧代线程已退出，才允许丢掉句柄重新创建。
            if !existing.is_shutdown_done() {
                return Err(format!(
                    "插件 {plugin_id} 的运行时正在退出，请稍后再打开"
                ));
            }
            if let Ok(mut guard) = self.workers.lock() {
                guard.remove(&worker_key);
            }
        }

        let worker = self.spawn_worker(scope, &entry)?;

        let mut guard = self.workers.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(existing) = guard.get(&worker_key).cloned() {
            return Ok(existing);
        }
        // Phase 3：多插件下的 Worker 上限与空闲回收，避免长期占用线程/内存
        const MAX_DESKTOP_WORKERS: usize = 24;
        let mut to_shutdown: Vec<Arc<RuntimeWorker>> = Vec::new();
        if guard.len() >= MAX_DESKTOP_WORKERS {
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis() as u64)
                .unwrap_or(0);
            let idle_keys: Vec<String> = guard
                .iter()
                .filter(|(key, item)| **key != worker_key && item.is_idle(now_ms))
                .map(|(key, _)| key.clone())
                .collect();
            for key in idle_keys {
                if let Some(item) = guard.remove(&key) {
                    to_shutdown.push(item);
                }
            }
            while guard.len() >= MAX_DESKTOP_WORKERS {
                let Some(oldest_key) = guard
                    .iter()
                    .filter(|(key, _)| **key != worker_key)
                    .min_by_key(|(_, item)| item.last_used_ms())
                    .map(|(key, _)| key.clone())
                else {
                    break;
                };
                if let Some(item) = guard.remove(&oldest_key) {
                    to_shutdown.push(item);
                }
            }
        }
        guard.insert(worker_key, worker.clone());
        drop(guard);
        for item in to_shutdown {
            item.shutdown();
        }
        Ok(worker)
    }

    /// 任务专用运行时（按任务隔离，不再与详情/列表共用交互线程）。
    pub fn task_worker_for(
        &self,
        scope: &PluginScope,
        task_id: i64,
    ) -> Result<Arc<RuntimeWorker>, String> {
        let key = format!("{}#task#{task_id}", scope.key());
        if let Some(existing) = self
            .task_workers
            .lock()
            .ok()
            .and_then(|guard| guard.get(&key).cloned())
        {
            return Ok(existing);
        }
        let plugin_id = scope.plugin_id.as_str();
        let entry = self
            .find(plugin_id)
            .ok_or_else(|| format!("插件 {plugin_id} 未加载"))?;
        if !entry.trusted {
            return Err(format!("插件 {plugin_id} 已停止使用"));
        }
        let worker = self.spawn_worker(scope, &entry)?;
        let mut guard = self
            .task_workers
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(existing) = guard.get(&key).cloned() {
            drop(guard);
            // 并发创建时保留先入表的那份，新的一份自行关闭
            worker.shutdown();
            return Ok(existing);
        }
        guard.insert(key, worker.clone());
        Ok(worker)
    }

    /// 释放任务专用运行时：任务完成/失败/取消后调用，线程随之退出。
    pub fn release_task_worker(&self, scope: &PluginScope, task_id: i64) {
        let key = format!("{}#task#{task_id}", scope.key());
        let worker = self
            .task_workers
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(&key));
        if let Some(worker) = worker {
            worker.shutdown();
        }
    }

    /// 停掉某个插件实例的运行时。
    pub fn drop_scope_worker(&self, scope: &PluginScope) {
        // 先请求取消后台任务，避免线程被 shutdown 卡在当前批
        lifeboard_core::services::plugin_task::cancel_scope(scope);
        let worker = self
            .workers
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(&scope.key()));
        let task_prefix = format!("{}#task#", scope.key());
        let task_workers: Vec<Arc<RuntimeWorker>> = self
            .task_workers
            .lock()
            .map(|mut guard| {
                let keys: Vec<String> = guard
                    .keys()
                    .filter(|key| key.starts_with(&task_prefix))
                    .cloned()
                    .collect();
                keys.into_iter().filter_map(|key| guard.remove(&key)).collect()
            })
            .unwrap_or_default();
        lifeboard_core::services::plugin_page::invalidate_plugin(&scope.plugin_id);
        if let Some(worker) = worker {
            worker.shutdown();
        }
        for worker in task_workers {
            worker.shutdown();
        }
    }

    /// 停止某插件的全部实例运行时（撤销信任、卸载、清数据时用）。
    pub fn drop_worker(&self, plugin_id: &str) {
        lifeboard_core::services::plugin_task::cancel_plugin(plugin_id);
        lifeboard_core::services::plugin_page::invalidate_plugin(plugin_id);
        let mut workers: Vec<Arc<RuntimeWorker>> = self
            .workers
            .lock()
            .map(|mut guard| {
                let keys: Vec<String> = guard
                    .keys()
                    .filter(|key| key.split('#').next() == Some(plugin_id))
                    .cloned()
                    .collect();
                keys.into_iter().filter_map(|key| guard.remove(&key)).collect()
            })
            .unwrap_or_default();
        if let Ok(mut guard) = self.task_workers.lock() {
            let keys: Vec<String> = guard
                .keys()
                .filter(|key| key.split('#').next() == Some(plugin_id))
                .cloned()
                .collect();
            workers.extend(keys.into_iter().filter_map(|key| guard.remove(&key)));
        }
        for worker in workers {
            worker.shutdown();
        }
    }

    pub fn shutdown_all(&self) {
        let mut workers: Vec<(String, Arc<RuntimeWorker>)> = self
            .workers
            .lock()
            .map(|mut guard| guard.drain().collect())
            .unwrap_or_default();
        if let Ok(mut guard) = self.task_workers.lock() {
            workers.extend(guard.drain());
        }
        for (_, worker) in workers {
            worker.shutdown();
        }
    }

    /// 插件私有数据目录。
    pub fn data_dir(&self, plugin_id: &str) -> Result<PathBuf, String> {
        files::plugin_data_dir(plugin_id)
    }

    /// 该插件活着的账号实例；默认实例始终在第一位。
    ///
    /// 数据库里没有默认行时也会兜底补一个——升级前的老数据只有默认实例，
    /// 不能因为缺少 `plugin_instance` 行就漏掉采集。
    pub fn instances(&self, plugin_id: &str) -> Vec<PluginInstanceInfo> {
        let mut list = self
            .db
            .with_writer(|conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT instanceId, label FROM plugin_instance \
                         WHERE pluginId = ? AND deletedAt IS NULL \
                         ORDER BY createdAt ASC, instanceId ASC",
                    )
                    .map_err(|error| error.to_string())?;
                let rows = stmt
                    .query_map([plugin_id], |row| {
                        Ok(PluginInstanceInfo {
                            instance_id: row.get(0)?,
                            label: row.get(1)?,
                        })
                    })
                    .map_err(|error| error.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|error| error.to_string())
            })
            .unwrap_or_default();
        if list.is_empty() {
            list.push(PluginInstanceInfo {
                instance_id: String::new(),
                label: "默认账号".to_string(),
            });
        } else if !list.iter().any(|item| item.instance_id.is_empty()) {
            list.insert(
                0,
                PluginInstanceInfo {
                    instance_id: String::new(),
                    label: "默认账号".to_string(),
                },
            );
        }
        list
    }

    /// 新建账号实例；先保证默认实例落库，避免「只有新账号、默认账号凭空消失」。
    pub fn create_instance(&self, plugin_id: &str, label: &str) -> Option<PluginInstanceInfo> {
        lifeboard_core::services::plugin_instances::create(&self.db, plugin_id, label)
    }

    pub fn rename_instance(&self, plugin_id: &str, instance_id: &str, label: &str) -> bool {
        lifeboard_core::services::plugin_instances::rename(&self.db, plugin_id, instance_id, label)
    }

    /// 软删实例；默认实例不允许删除（它承载升级前的历史数据）。
    pub fn delete_instance(&self, plugin_id: &str, instance_id: &str) -> bool {
        lifeboard_core::services::plugin_instances::delete(&self.db, plugin_id, instance_id)
    }
}

/// 由一个包构造身份信息；JS 插件的「签名」是内容哈希（大写）。
pub fn package_info_of(package: &PluginPackage, _archive_name: String) -> trust::PackageInfo {
    let hash = package.content_hash.to_uppercase();
    trust::PackageInfo {
        package_name: package.manifest.id.clone(),
        version_code: package.manifest.version_code,
        version_name: package.manifest.version.clone(),
        signature_hashes: if hash.is_empty() { Vec::new() } else { vec![hash] },
        signed: !package.content_hash.is_empty(),
        content_addressed: true,
    }
}
