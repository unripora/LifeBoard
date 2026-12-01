//! 代理服务生命周期：配置、启停、令牌、白名单视图、状态快照。

use super::super::policy;
use super::super::store::ProxyStore;
use super::super::types::{
    ProxyAuditEntry, ProxyBackend, ProxyConfig, ProxyConfigureRequest, ProxyStatus, REMOTE_HOST,
};
use super::http::accept_loop;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

const MAX_BIND_ATTEMPTS: u8 = 3;

/// 业务后端（令牌/白名单在 store，网络在 backend）。
pub(super) struct Shared {
    pub(super) store: Mutex<ProxyStore>,
    pub(super) backend: Arc<dyn ProxyBackend>,
}

impl Shared {
    /// `/fetch` 用的生效白名单：`None` 表示插件未安装或 manifest 不可读。
    ///
    /// 与 [`ProxyService::allowlist`] 同一口径：store 覆盖值优先，无覆盖回落 manifest。
    pub(super) fn effective_allowlist(&self, plugin_id: &str) -> Option<Vec<String>> {
        let manifest = self.backend.manifest_allowlist(plugin_id)?;
        let override_entries = self.store.lock().unwrap().allowlist_override(plugin_id);
        Some(pick_effective(override_entries, manifest))
    }
}

/// 覆盖值优先，其次 manifest（两处白名单视图共用）。
fn pick_effective(override_entries: Option<Vec<String>>, manifest: Vec<String>) -> Vec<String> {
    override_entries.unwrap_or(manifest)
}

struct Running {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct Runtime {
    running: Option<Running>,
    actual_port: u16,
    running_host: Option<String>,
}

/// 代理服务：配置/状态/监听生命周期。
pub struct ProxyService {
    shared: Arc<Shared>,
    runtime: Mutex<Runtime>,
}

/// 白名单视图，对应 Kotlin `PluginProxyAllowlistDto`。
///
/// 字段名对齐 Kotlin：覆盖值序列化为 `override`，不是 `overrideEntries`。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllowlistInfo {
    pub plugin_id: String,
    pub manifest: Vec<String>,
    #[serde(rename = "override")]
    pub override_entries: Option<Vec<String>>,
    pub effective: Vec<String>,
    pub overridden: bool,
}

impl ProxyService {
    pub fn new(store: ProxyStore, backend: Arc<dyn ProxyBackend>) -> Self {
        Self {
            shared: Arc::new(Shared { store: Mutex::new(store), backend }),
            runtime: Mutex::new(Runtime::default()),
        }
    }

    /// 壳启动时调用：配置里 enabled 就恢复监听。
    pub fn restore(&self) {
        let config = self.with_store(|store| store.config());
        if config.enabled {
            let status = self.start(config);
            if let Some(message) = status.message {
                eprintln!("[lifeboard-core] 代理恢复失败：{message}");
            }
        }
    }

    pub fn status(&self) -> ProxyStatus {
        let config = self.with_store(|store| store.config());
        self.build_status(&config, None, false)
    }

    pub fn configure(&self, request: ProxyConfigureRequest) -> ProxyStatus {
        let current = self.with_store(|store| store.config());
        let host = request
            .host
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(&current.host)
            .to_string();
        if host != super::super::types::DEFAULT_HOST && host != REMOTE_HOST {
            return self.build_status(
                &current,
                Some(format!(
                    "绑定地址只支持 {} 或 {REMOTE_HOST}",
                    super::super::types::DEFAULT_HOST
                )),
                false,
            );
        }
        let port = request.port.unwrap_or(current.port as i32).clamp(0, 65535) as u16;
        let ip_allowlist = policy::normalize_ips(
            &request
                .ip_allowlist
                .unwrap_or_else(|| current.ip_allowlist.clone()),
        );
        // 只有绑 0.0.0.0 时保留确认标记；切回本机即视为风险解除
        let remote_confirmed = if host == REMOTE_HOST {
            request.remote_confirmed || current.remote_confirmed
        } else {
            false
        };
        if request.enabled && host == REMOTE_HOST && !remote_confirmed {
            return self.build_status(
                &current,
                Some("绑定 0.0.0.0 允许局域网访问，需要二次确认".into()),
                true,
            );
        }

        let next = ProxyConfig {
            enabled: request.enabled,
            host,
            port,
            remote_confirmed,
            ip_allowlist,
        };
        self.with_store(|store| store.update_config(next.clone()));
        if !next.enabled {
            self.stop();
            return self.build_status(&next, None, false);
        }
        self.start(next)
    }

    pub fn stop(&self) {
        let running = {
            let mut runtime = self.runtime.lock().unwrap();
            runtime.actual_port = 0;
            runtime.running_host = None;
            runtime.running.take()
        };
        if let Some(mut running) = running {
            running.stop.store(true, Ordering::SeqCst);
            if let Some(handle) = running.handle.take() {
                let _ = handle.join();
            }
            eprintln!("[lifeboard-core] 插件代理已停止");
        }
    }

    pub fn token(&self, plugin_id: &str, rotate: bool) -> String {
        self.with_store(|store| store.token_for(plugin_id, rotate))
    }

    pub fn audits(&self, limit: usize) -> Vec<ProxyAuditEntry> {
        self.with_store(|store| store.records(limit))
    }

    pub fn allowlist(&self, plugin_id: &str) -> AllowlistInfo {
        let manifest = self
            .shared
            .backend
            .manifest_allowlist(plugin_id)
            .unwrap_or_default();
        let override_entries = self.with_store(|store| store.allowlist_override(plugin_id));
        let effective = pick_effective(override_entries.clone(), manifest.clone());
        AllowlistInfo {
            plugin_id: plugin_id.to_string(),
            manifest,
            overridden: override_entries.is_some(),
            override_entries,
            effective,
        }
    }

    /// `reset=true` 删除覆盖；否则校验并写入覆盖值。
    pub fn set_allowlist(
        &self,
        plugin_id: &str,
        entries: &[String],
        reset: bool,
    ) -> Result<AllowlistInfo, String> {
        if reset {
            self.with_store(|store| store.set_allowlist_override(plugin_id, None));
            return Ok(self.allowlist(plugin_id));
        }
        let mut normalized = Vec::new();
        for raw in entries {
            let entry = policy::normalize_allowlist_entry(raw)
                .ok_or_else(|| format!("白名单条目不合法：\"{raw}\"（只接受域名或 *.域名）"))?;
            if !normalized.contains(&entry) {
                normalized.push(entry);
            }
        }
        self.with_store(|store| store.set_allowlist_override(plugin_id, Some(normalized)));
        Ok(self.allowlist(plugin_id))
    }

    // ───────── 内部 ─────────

    fn with_store<T>(&self, f: impl FnOnce(&mut ProxyStore) -> T) -> T {
        let mut store = self.shared.store.lock().unwrap();
        f(&mut store)
    }

    fn build_status(
        &self,
        config: &ProxyConfig,
        message: Option<String>,
        requires_confirmation: bool,
    ) -> ProxyStatus {
        let (running, actual_port, running_host) = {
            let runtime = self.runtime.lock().unwrap();
            // 监听线程遇致命错误会自行置 stop：此时即使句柄还在，也不再算运行中
            let alive = runtime
                .running
                .as_ref()
                .map(|running| !running.stop.load(Ordering::SeqCst))
                .unwrap_or(false);
            (alive, runtime.actual_port, runtime.running_host.clone())
        };
        let host = running_host.unwrap_or_else(|| config.host.clone());
        let base_url = if running {
            Some(format!("http://{}:{actual_port}", display_host(&host)))
        } else {
            None
        };
        ProxyStatus {
            available: true,
            enabled: config.enabled,
            running,
            host: host.clone(),
            port: config.port,
            actual_port: if running { actual_port } else { 0 },
            base_url,
            remote: host == REMOTE_HOST,
            remote_confirmed: config.remote_confirmed,
            requires_confirmation,
            ip_allowlist: config.ip_allowlist.clone(),
            message,
        }
    }

    fn start(&self, config: ProxyConfig) -> ProxyStatus {
        self.stop();
        let mut last_error = None;
        for attempt in 0..MAX_BIND_ATTEMPTS {
            let port = if attempt == 0 { config.port } else { 0 };
            match std::net::TcpListener::bind((config.host.as_str(), port)) {
                Ok(listener) => {
                    let actual = listener.local_addr().map(|addr| addr.port()).unwrap_or(0);
                    listener.set_nonblocking(true).ok();
                    let stop = Arc::new(AtomicBool::new(false));
                    let shared = Arc::clone(&self.shared);
                    let bound_host = config.host.clone();
                    let flag = Arc::clone(&stop);
                    let handle = thread::spawn(move || {
                        accept_loop(listener, shared, bound_host, flag);
                    });
                    {
                        let mut runtime = self.runtime.lock().unwrap();
                        runtime.running = Some(Running { stop, handle: Some(handle) });
                        runtime.actual_port = actual;
                        runtime.running_host = Some(config.host.clone());
                    }
                    eprintln!(
                        "[lifeboard-core] 插件代理已启动：http://{}:{actual}",
                        display_host(&config.host)
                    );
                    return self.build_status(&config, None, false);
                }
                Err(error) => last_error = Some(error.to_string()),
            }
        }
        self.build_status(
            &config,
            Some(format!(
                "端口绑定失败：{}",
                last_error.unwrap_or_else(|| "未知错误".into())
            )),
            false,
        )
    }
}

impl Drop for ProxyService {
    fn drop(&mut self) {
        self.stop();
    }
}

fn display_host(host: &str) -> &str {
    if host == REMOTE_HOST {
        super::super::types::DEFAULT_HOST
    } else {
        host
    }
}
