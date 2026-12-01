//! 插件列表与详情（Phase 5.14）。
//!
//! 移植 Kotlin `PluginPageService` 的编排：扫描 → 安装 → 信任 → 登录 → 详情。
//! 身份（包名 + 签名指纹）只从宿主扫描结果里取，桥参数只带 `pluginId` /
//! `archiveName`，前端无法用自造指纹把未授权插件「点」成已信任。
//!
//! 宿主未装配时全部走 Kotlin 的空后端分支：空列表、`false`、失败文案，
//! 不 panic 也不假装安装成功。

use crate::platform::plugin::{
    AuthState, FilePicker, PendingPlugin, PluginDetailStore, PluginHealth, PluginHost,
    PluginInstallResult, PluginInvoker, PluginSessions, PluginSummary,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

/// 上一次扫描的快照与覆盖冲突的包名；信任/启停的身份从这里取。
#[derive(Debug, Default)]
pub struct PluginPageState {
    pub installed: Vec<PluginSummary>,
    pub pending: Vec<PendingPlugin>,
    pub conflict_package: Option<String>,
}

/// 插件页入口；持 Arc，桥层每个方法克隆一份即可，不共享可变引用。
#[derive(Clone)]
pub struct PluginService {
    host: Option<Arc<dyn PluginHost>>,
    invoker: Option<Arc<dyn PluginInvoker>>,
    detail: Option<Arc<dyn PluginDetailStore>>,
    picker: Option<Arc<dyn FilePicker>>,
    sessions: Option<Arc<dyn PluginSessions>>,
    state: Arc<Mutex<PluginPageState>>,
}

impl Default for PluginService {
    /// 全部后端为空：测试与只读外壳用，行为等同未装配。
    fn default() -> Self {
        Self {
            host: None,
            invoker: None,
            detail: None,
            picker: None,
            sessions: None,
            state: Arc::new(Mutex::new(PluginPageState::default())),
        }
    }
}

impl PluginService {
    pub fn new(
        host: Option<Arc<dyn PluginHost>>,
        invoker: Option<Arc<dyn PluginInvoker>>,
        detail: Option<Arc<dyn PluginDetailStore>>,
        picker: Option<Arc<dyn FilePicker>>,
        state: Arc<Mutex<PluginPageState>>,
    ) -> Self {
        Self {
            host,
            invoker,
            detail,
            picker,
            sessions: None,
            state,
        }
    }

    /// 装配会话能力；未装配时 `session:<key>:*` 绑定按「由插件提供」降级。
    pub fn with_sessions(mut self, sessions: Option<Arc<dyn PluginSessions>>) -> Self {
        self.sessions = sessions;
        self
    }

    /// 从应用服务容器装配。
    pub fn from_services(services: &crate::services::AppServices) -> Self {
        Self::new(
            services.plugin_host_arc(),
            services.plugin_invoker_arc(),
            services.plugin_detail_arc(),
            services.file_picker_arc(),
            services.plugin_state_arc(),
        )
        .with_sessions(services.plugin_sessions_arc())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, PluginPageState> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn host(&self) -> Option<&dyn PluginHost> {
        self.host.as_deref()
    }

    fn invoker(&self) -> Option<&dyn PluginInvoker> {
        self.invoker.as_deref()
    }

    fn detail_store(&self) -> Option<&dyn PluginDetailStore> {
        self.detail.as_deref()
    }

    fn picker(&self) -> Option<&dyn FilePicker> {
        self.picker.as_deref()
    }

    /// `plugin.list`：一次扫描给齐三栏。
    pub fn list(&self) -> Value {
        let Some(host) = self.host() else {
            return json!({
                "installed": [],
                "pending": [],
                "broken": [],
                "ready": true,
            });
        };
        let installed = host.refresh();
        let pending = host.pending();
        let broken = host.broken();
        json!({
            "installed": installed.iter().map(summary_json).collect::<Vec<_>>(),
            "pending": pending.iter().map(pending_json).collect::<Vec<_>>(),
            "broken": broken.iter().map(pending_json).collect::<Vec<_>>(),
            "ready": true,
        })
    }

    /// `plugin.page`：引擎不可用时整页降级，不列空列表骗用户。
    pub fn page(&self) -> Value {
        let Some(host) = self.host() else {
            return json!({
                "engineUnavailable": false,
                "installed": [],
                "pending": [],
                "broken": [],
            });
        };
        if !host.engine_available() {
            let mut state = self.lock();
            state.installed.clear();
            state.pending.clear();
            return json!({
                "engineUnavailable": true,
                "installed": [],
                "pending": [],
                "broken": [],
            });
        }
        let installed = host.refresh();
        let pending = host.pending();
        let broken = host.broken();
        let rows: Vec<Value> = installed.iter().map(|item| self.row_json(item)).collect();
        {
            let mut state = self.lock();
            state.installed = installed;
            state.pending = pending.clone();
        }
        json!({
            "engineUnavailable": false,
            "installed": rows,
            "pending": pending.iter().map(pending_json).collect::<Vec<_>>(),
            "broken": broken.iter().map(pending_json).collect::<Vec<_>>(),
        })
    }

    /// `plugin.install`：选文件 → 安装 → 停在待信任。
    pub fn install(&self) -> Value {
        let (Some(host), Some(picker)) = (self.host(), self.picker()) else {
            return json!({ "kind": "FAILED", "message": "当前环境不支持选择文件" });
        };
        let Some(path) = picker.pick_file() else {
            return json!({ "kind": "CANCELLED" });
        };
        match host.install(&path) {
            PluginInstallResult::Installed {
                package_name,
                version_name,
            } => json!({
                "kind": "INSTALLED",
                "packageName": package_name,
                "versionName": version_name,
                "message": format!("已导入 {package_name}，确认指纹后才会启用"),
            }),
            PluginInstallResult::Conflict {
                package_name,
                incoming_version_name,
                existing_version_name,
            } => {
                self.lock().conflict_package = Some(package_name.clone());
                json!({
                    "kind": "CONFLICT",
                    "packageName": package_name,
                    "versionName": incoming_version_name,
                    "existingVersionName": existing_version_name,
                })
            }
            PluginInstallResult::Failed { reason } => {
                json!({ "kind": "FAILED", "message": reason })
            }
        }
    }

    /// `plugin.overwrite`：`confirm=false` 放弃这次覆盖并清掉暂存。
    pub fn overwrite(&self, confirm: bool) -> bool {
        let package_name = self.lock().conflict_package.take();
        if !confirm {
            if let Some(host) = self.host() {
                host.discard_staged();
            }
            return true;
        }
        let (Some(host), Some(package_name)) = (self.host(), package_name) else {
            return false;
        };
        host.confirm_overwrite(&package_name)
    }

    /// `plugin.trust`：包名与指纹取自待处理快照，无签名不可信任。
    pub fn trust(&self, archive_name: &str) -> bool {
        let (Some(host), Some(row)) = (self.host(), self.find_pending(archive_name)) else {
            return false;
        };
        if row.unsigned {
            return false;
        }
        host.trust(&row.package_name, &row.signature_hashes)
    }

    /// `plugin.deletePending`：待信任与坏包共用这一条删除路径。
    pub fn delete_pending(&self, archive_name: &str) -> bool {
        self.host()
            .map(|host| host.uninstall_pending(archive_name))
            .unwrap_or(false)
    }

    /// `plugin.enabled`：开 = 按当前盘的签名重新信任，关 = 停止使用。
    pub fn set_enabled(&self, plugin_id: &str, enabled: bool) -> bool {
        let Some(host) = self.host() else {
            return false;
        };
        if !enabled {
            return host.revoke_trust(plugin_id);
        }
        let summary = self.find_installed(plugin_id);
        let Some(summary) = summary else {
            return false;
        };
        host.trust(&summary.package_name, &summary.signature_hashes)
    }

    /// `plugin.uninstall`。
    pub fn uninstall(&self, plugin_id: &str, clear_data: bool) -> bool {
        self.host()
            .map(|host| host.uninstall(plugin_id, clear_data))
            .unwrap_or(false)
    }

    /// `plugin.clearData`：清数据但保留包与信任关系。
    pub fn clear_data(&self, plugin_id: &str) -> bool {
        self.host()
            .map(|host| host.clear_plugin_data(plugin_id))
            .unwrap_or(false)
    }

    /// `plugin.sync`：只有真正的失败才 `ok=false`。
    pub fn sync(&self, plugin_id: &str) -> Value {
        super::plugin_auth::sync(self.invoker(), plugin_id)
    }

    /// `plugin.auth`：多轮登录状态机的一次调用。
    pub fn auth(&self, plugin_id: &str, intent: &str, values: &BTreeMap<String, String>) -> Value {
        let display_name = self
            .find_installed(plugin_id)
            .map(|item| item.display_name)
            .unwrap_or_else(|| plugin_id.to_string());
        super::plugin_auth::auth(self.invoker(), plugin_id, &display_name, intent, values)
    }

    /// `plugin.detail`：未信任的插件不调用 `detailUi`。
    pub fn detail(&self, plugin_id: &str) -> Value {
        let summary = self.find_installed(plugin_id);
        let Some(summary) = summary else {
            return json!({ "info": Value::Null, "root": Value::Null });
        };
        let raw = if summary.trusted {
            self.invoker()
                .and_then(|invoker| invoker.detail_ui(plugin_id))
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };

        // 出现 `session:<key>:*` 绑定就把会话驱动起来；宿主只投递、不等网络，
        // 消息随后经 `ctx.session.emit` 推回，前端轮询再取到。
        if let Some(sessions) = self.sessions.as_deref() {
            if let Some(key) = super::plugin_node::first_session_key(&raw) {
                sessions.ensure(plugin_id, &key);
            }
        }
        let root = super::plugin_node::normalize_with(raw, &|reference| {
            let sessions = self.sessions.as_deref()?;
            session_binding_value(plugin_id, sessions, reference)
        });
        json!({ "info": self.row_json(&summary), "root": root })
    }

    /// `plugin.detail.raw`：只读宿主已存数据，不触发采集。
    pub fn detail_raw(&self, plugin_id: &str, from: Option<&str>, to: &str) -> Value {
        let Some(store) = self.detail_store() else {
            return json!({ "groups": [], "availableFrom": Value::Null, "availableTo": Value::Null });
        };
        let page = store.raw_records(plugin_id, from, to);
        let groups: Vec<Value> = page
            .groups
            .into_iter()
            .map(|group| {
                json!({
                    "metricKey": group.metric_key,
                    "displayName": group.display_name,
                    "unit": group.unit,
                    "records": group.records.into_iter().map(|record| json!({
                        "timestamp": record.timestamp,
                        "value": record.value,
                        "detail": record.detail,
                    })).collect::<Vec<_>>(),
                })
            })
            .collect();
        let (available_from, available_to) = match page.available {
            Some((from, to)) => (Value::String(from), Value::String(to)),
            None => (Value::Null, Value::Null),
        };
        json!({
            "groups": groups,
            "availableFrom": available_from,
            "availableTo": available_to,
        })
    }

    fn find_pending(&self, archive_name: &str) -> Option<PendingPlugin> {
        if let Some(found) = self
            .lock()
            .pending
            .iter()
            .find(|item| item.archive_name == archive_name)
        {
            return Some(found.clone());
        }
        self.host()
            .map(|host| host.pending())
            .unwrap_or_default()
            .into_iter()
            .find(|item| item.archive_name == archive_name)
    }

    fn find_installed(&self, plugin_id: &str) -> Option<PluginSummary> {
        if let Some(found) = self
            .lock()
            .installed
            .iter()
            .find(|item| item.plugin_id == plugin_id)
        {
            return Some(found.clone());
        }
        self.host()
            .map(|host| host.refresh())
            .unwrap_or_default()
            .into_iter()
            .find(|item| item.plugin_id == plugin_id)
    }

    /// 列表行：健康度与登录态只对已信任插件求值。
    fn row_json(&self, summary: &PluginSummary) -> Value {
        let health = if summary.trusted {
            self.invoker().and_then(|invoker| invoker.health(&summary.plugin_id))
        } else {
            None
        };
        let (healthy, health_message) = match &health {
            None => (Value::Null, String::new()),
            Some(PluginHealth::Healthy) => (json!(true), String::new()),
            Some(PluginHealth::Degraded { message })
            | Some(PluginHealth::Broken { message }) => (json!(false), message.clone()),
        };

        let asked = summary.needs_login && summary.trusted && self.invoker().is_some();
        let auth: Option<AuthState> = if asked {
            self.invoker().and_then(|invoker| invoker.auth_state(&summary.plugin_id))
        } else {
            None
        };
        let logged_out = matches!(
            auth,
            Some(AuthState::LoggedOut) | Some(AuthState::Expired { .. })
        );
        let login_text = match &auth {
            None => String::new(),
            Some(AuthState::LoggedIn { account_name: Some(name) }) => format!("已登录：{name}"),
            Some(AuthState::LoggedIn { account_name: None }) => "已登录".to_string(),
            Some(AuthState::Expired { message }) => message
                .clone()
                .unwrap_or_else(|| "登录已过期".to_string()),
            Some(AuthState::LoggedOut) => "未登录".to_string(),
        };
        let mut row = summary_json(summary);
        let object = row.as_object_mut().expect("summary_json 必为对象");
        object.insert("healthy".to_string(), healthy);
        object.insert("healthMessage".to_string(), json!(health_message));
        object.insert("loginText".to_string(), json!(login_text));
        object.insert(
            "needsLoginAction".to_string(),
            json!(summary.needs_login && summary.trusted && (logged_out || (asked && auth.is_none()))),
        );
        object.insert(
            "authStateUnknown".to_string(),
            json!(asked && auth.is_none()),
        );
        row
    }
}

/// 把一条 `session:<key>:<field>` 绑定求值成静态值；没有快照时返回 `None`。
fn session_binding_value(
    plugin_id: &str,
    sessions: &dyn PluginSessions,
    reference: &str,
) -> Option<Value> {
    let (key, field) = super::plugin_node::parse_session_ref(reference)?;
    let snapshot = sessions.snapshot(plugin_id, &key)?;
    match field.as_str() {
        "messages" => Some(Value::Array(
            snapshot
                .messages
                .iter()
                .map(|message| {
                    json!({
                        "role": message.role,
                        "text": message.text,
                        "id": message.id,
                        "turnId": message.turn_id,
                        "timeLabel": message.time_label,
                        "pending": message.pending,
                        "detail": message.detail,
                    })
                })
                .collect(),
        )),
        "status" => Some(json!(snapshot.status)),
        "inputEnabled" => Some(json!(snapshot.input_enabled)),
        _ => None,
    }
}

fn summary_json(item: &PluginSummary) -> Value {
    json!({
        "pluginId": item.plugin_id,
        "displayName": item.display_name,
        "packageName": item.package_name,
        "versionName": item.version_name,
        "archiveName": item.archive_name,
        "metricCount": item.metric_count,
        "trusted": item.trusted,
        "signatureHashes": item.signature_hashes,
        "needsLogin": item.needs_login,
    })
}

fn pending_json(item: &PendingPlugin) -> Value {
    json!({
        "archiveName": item.archive_name,
        "packageName": item.package_name,
        "versionName": item.version_name,
        "unsigned": item.unsigned,
        "reason": item.reason,
        "signatureHashes": item.signature_hashes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 未装配时列表与详情走空后端分支() {
        let service = PluginService::default();

        let list = service.list();
        assert_eq!(list["ready"], true);
        assert!(list["installed"].as_array().unwrap().is_empty());

        let page = service.page();
        assert_eq!(page["engineUnavailable"], false);
        assert!(page["installed"].as_array().unwrap().is_empty());

        let detail = service.detail("com.demo");
        assert_eq!(detail["info"], Value::Null);
        assert_eq!(detail["root"], Value::Null);

        let raw = service.detail_raw("com.demo", None, "2026-11-30");
        assert!(raw["groups"].as_array().unwrap().is_empty());
        assert_eq!(raw["availableFrom"], Value::Null);
    }

    #[test]
    fn 未装配时写入与动作明确失败() {
        let service = PluginService::default();

        assert_eq!(service.install()["kind"], "FAILED");
        assert_eq!(service.install()["message"], "当前环境不支持选择文件");
        assert!(!service.overwrite(true));
        assert!(!service.trust("a.jsplugin"));
        assert!(!service.delete_pending("a.jsplugin"));
        assert!(!service.set_enabled("com.demo", true));
        assert!(!service.uninstall("com.demo", true));
        assert!(!service.clear_data("com.demo"));

        let sync = service.sync("com.demo");
        assert_eq!(sync["ok"], false);
        assert_eq!(sync["message"], "插件能力未装配");

        let auth = service.auth("com.demo", "OPEN", &BTreeMap::new());
        assert_eq!(auth["state"], "FAILED");
        assert_eq!(auth["pluginId"], "com.demo");
        assert_eq!(auth["displayName"], "com.demo");
        assert_eq!(auth["error"], "插件能力未装配");
    }
}
