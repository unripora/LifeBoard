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
    PluginInstallResult, PluginInstanceInfo, PluginInvoker, PluginScope, PluginSessions,
    PluginSummary,
};
use crate::services::plugin_task;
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
        // 每行都要跑一次插件代码（health/authState），个别插件会在 health 里发网络请求。
        // 串行会把整页拖到最慢的那个插件；按插件并行，最坏只多等一个。
        let rows: Vec<Value> = std::thread::scope(|threads| {
            let handles: Vec<_> = installed
                .iter()
                .map(|item| {
                    let scope = PluginScope::plugin(&item.plugin_id);
                    threads.spawn(move || self.row_json(item, &scope))
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap_or(Value::Null))
                .collect()
        });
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
        // 覆盖安装会换掉正在执行的脚本，任务只能中途中断：拒绝并让用户等任务结束。
        if plugin_busy(&package_name) {
            return false;
        }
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
            // 后台任务正在驱动这个插件的 taskStep：此时撤销信任会把运行时抽走，
            // 任务只能以「中断」收场。拒绝并让界面提示任务结束再试。
            if plugin_busy(plugin_id) {
                return false;
            }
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
        if plugin_busy(plugin_id) {
            return false;
        }
        self.host()
            .map(|host| host.uninstall(plugin_id, clear_data))
            .unwrap_or(false)
    }

    /// `plugin.clearData`：清数据但保留包与信任关系。
    pub fn clear_data(&self, plugin_id: &str) -> bool {
        if plugin_busy(plugin_id) {
            return false;
        }
        self.host()
            .map(|host| host.clear_plugin_data(plugin_id))
            .unwrap_or(false)
    }

    /// 该插件的全部存活实例作用域；默认实例固定存在。
    fn scopes(&self, plugin_id: &str) -> Vec<PluginScope> {
        let mut instances = self
            .host()
            .map(|host| host.instances(plugin_id))
            .unwrap_or_default();
        if instances.is_empty() {
            instances.push(PluginInstanceInfo::default());
        }
        if !instances.iter().any(|item| item.instance_id.is_empty()) {
            instances.insert(0, PluginInstanceInfo::default());
        }
        instances
            .into_iter()
            .map(|item| PluginScope::new(plugin_id, item.instance_id))
            .collect()
    }

    /// `plugin.sync`：不指定实例时逐个采集该插件的全部账号。
    ///
    /// 单个实例失败不阻断其它实例：数据照常落库，整体结果汇总失败原因。
    pub fn sync(&self, plugin_id: &str, instance_id: &str) -> Value {
        let scopes = if instance_id.is_empty() {
            self.scopes(plugin_id)
        } else {
            vec![PluginScope::new(plugin_id, instance_id)]
        };
        if scopes.len() <= 1 {
            let scope = scopes
                .first()
                .cloned()
                .unwrap_or_else(|| PluginScope::plugin(plugin_id));
            return super::plugin_auth::sync(self.invoker(), &scope);
        }
        let Some(invoker) = self.invoker() else {
            return json!({ "ok": false, "message": "插件能力未装配" });
        };
        let mut written = 0i64;
        let mut failures: Vec<String> = Vec::new();
        let mut no_data = 0usize;
        let mut not_logged_in = 0usize;
        for scope in &scopes {
            match invoker.collect_now(scope) {
                crate::platform::plugin::CollectOutcome::Success { written: count } => {
                    written += count
                }
                crate::platform::plugin::CollectOutcome::NoData => no_data += 1,
                crate::platform::plugin::CollectOutcome::NotLoggedIn => not_logged_in += 1,
                crate::platform::plugin::CollectOutcome::Failed { reason } => failures.push(reason),
            }
        }
        let mut message = format!("已同步 {} 个账号，写入 {written} 项", scopes.len());
        if no_data > 0 {
            message.push_str(&format!("，{no_data} 个没有数据"));
        }
        if not_logged_in > 0 {
            message.push_str(&format!("，{not_logged_in} 个未登录"));
        }
        if !failures.is_empty() {
            message.push_str(&format!("，{} 个失败：{}", failures.len(), failures.join("；")));
        }
        json!({
            "ok": failures.is_empty() && not_logged_in == 0,
            "message": message,
        })
    }

    /// `plugin.auth`：多轮登录状态机的一次调用。
    pub fn auth(
        &self,
        plugin_id: &str,
        instance_id: &str,
        intent: &str,
        values: &BTreeMap<String, String>,
    ) -> Value {
        let display_name = self
            .find_installed(plugin_id)
            .map(|item| item.display_name)
            .unwrap_or_else(|| plugin_id.to_string());
        let scope = PluginScope::new(plugin_id, instance_id);
        super::plugin_auth::auth(self.invoker(), &scope, &display_name, intent, values)
    }

    /// `plugin.detail`：未信任的插件不调用 `detailUi`。
    pub fn detail(&self, plugin_id: &str, instance_id: &str) -> Value {
        let summary = self.find_installed(plugin_id);
        let Some(summary) = summary else {
            return json!({ "info": Value::Null, "root": Value::Null });
        };
        let scope = PluginScope::new(plugin_id, instance_id);
        let raw = if summary.trusted {
            self.invoker()
                .and_then(|invoker| invoker.detail_ui(&scope))
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };

        // 出现 `session:<key>:*` 绑定就把会话驱动起来；宿主只投递、不等网络，
        // 消息随后经 `ctx.session.emit` 推回，前端轮询再取到。
        if let Some(sessions) = self.sessions.as_deref() {
            if let Some(key) = super::plugin_node::first_session_key(&raw) {
                sessions.ensure(&scope, &key);
            }
        }
        let root = super::plugin_node::normalize_with(raw, &|reference| {
            let sessions = self.sessions.as_deref()?;
            session_binding_value(&scope, sessions, reference)
        });
        let instances = self
            .host()
            .map(|host| host.instances(plugin_id))
            .unwrap_or_else(|| vec![crate::platform::plugin::PluginInstanceInfo::default()])
            .into_iter()
            .map(|item| {
                json!({
                    "instanceId": item.instance_id,
                    "label": item.label,
                })
            })
            .collect::<Vec<_>>();
        json!({
            "info": self.row_json(&summary, &scope),
            "root": root,
            "instances": instances,
            "instanceId": instance_id,
        })
    }

    /// `plugin.detail.raw`：只读宿主已存数据，不触发采集。
    pub fn detail_raw(
        &self,
        plugin_id: &str,
        instance_id: &str,
        from: Option<&str>,
        to: &str,
    ) -> Value {
        let Some(store) = self.detail_store() else {
            return json!({ "groups": [], "availableFrom": Value::Null, "availableTo": Value::Null });
        };
        let scope = PluginScope::new(plugin_id, instance_id);
        let page = store.raw_records(&scope, from, to);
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

    /// 列表行：健康度与登录态只对已信任插件求值（列表按默认实例展示）。
    fn row_json(&self, summary: &PluginSummary, scope: &PluginScope) -> Value {
        let health = if summary.trusted {
            self.invoker().and_then(|invoker| invoker.health(scope))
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
            self.invoker().and_then(|invoker| invoker.auth_state(scope))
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
    scope: &PluginScope,
    sessions: &dyn PluginSessions,
    reference: &str,
) -> Option<Value> {
    let (key, field) = super::plugin_node::parse_session_ref(reference)?;
    let snapshot = sessions.snapshot(scope, &key)?;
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

/// 插件是否还有没跑完的后台任务。
///
/// 两条来源都要查：桌面由 Rust 驱动（`plugin_task` 的登记表），Android 在 Kotlin
/// 里驱动 `taskStep`，只把任务写进 `background` 表（owner = pluginId）。
/// 只查其中一条，另一端的「任务运行中禁止卸载/停用」就会形同虚设。
fn plugin_busy(plugin_id: &str) -> bool {
    plugin_task::is_plugin_running(plugin_id)
        || crate::services::background::global().is_owner_running(plugin_id)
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
        "logo": item.logo,
        "surfaceAvailable": item.surface_available,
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

        let detail = service.detail("com.demo", "");
        assert_eq!(detail["info"], Value::Null);
        assert_eq!(detail["root"], Value::Null);

        let raw = service.detail_raw("com.demo", "", None, "2026-11-30");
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

        let sync = service.sync("com.demo", "");
        assert_eq!(sync["ok"], false);
        assert_eq!(sync["message"], "插件能力未装配");

        let auth = service.auth("com.demo", "", "OPEN", &BTreeMap::new());
        assert_eq!(auth["state"], "FAILED");
        assert_eq!(auth["pluginId"], "com.demo");
        assert_eq!(auth["displayName"], "com.demo");
        assert_eq!(auth["error"], "插件能力未装配");
    }

    #[derive(Default)]
    struct RecordingInvoker {
        seen: Mutex<Vec<String>>,
    }

    impl RecordingInvoker {
        fn seen(&self) -> Vec<String> {
            self.seen.lock().unwrap().clone()
        }
    }

    impl PluginInvoker for RecordingInvoker {
        fn health(&self, _: &PluginScope) -> Option<PluginHealth> {
            None
        }
        fn auth_state(&self, _: &PluginScope) -> Option<AuthState> {
            None
        }
        fn detail_ui(&self, _: &PluginScope) -> Option<Value> {
            None
        }
        fn collect_now(&self, scope: &PluginScope) -> crate::platform::plugin::CollectOutcome {
            self.seen.lock().unwrap().push(scope.instance_id.clone());
            crate::platform::plugin::CollectOutcome::Success { written: 1 }
        }
        fn login(
            &self,
            _: &PluginScope,
            _: &str,
            _: &BTreeMap<String, String>,
        ) -> crate::platform::plugin::LoginResult {
            crate::platform::plugin::LoginResult::Success
        }
        fn logout(&self, _: &PluginScope) {}
        fn action(
            &self,
            _: &PluginScope,
            _: &str,
            _: Option<&str>,
        ) -> crate::platform::plugin::ActionResult {
            crate::platform::plugin::ActionResult::Done
        }
        fn submit_session(&self, _: &PluginScope, _: &str, _: &str) -> bool {
            false
        }
    }

    struct InstanceHost;
    impl PluginHost for InstanceHost {
        fn engine_available(&self) -> bool {
            true
        }
        fn refresh(&self) -> Vec<PluginSummary> {
            vec![PluginSummary {
                plugin_id: "p1".into(),
                display_name: "插件一".into(),
                trusted: true,
                ..Default::default()
            }]
        }
        fn pending(&self) -> Vec<PendingPlugin> {
            vec![]
        }
        fn broken(&self) -> Vec<PendingPlugin> {
            vec![]
        }
        fn install(&self, _: &str) -> PluginInstallResult {
            PluginInstallResult::Failed {
                reason: "no".into(),
            }
        }
        fn confirm_overwrite(&self, _: &str) -> bool {
            false
        }
        fn discard_staged(&self) {}
        fn trust(&self, _: &str, _: &[String]) -> bool {
            false
        }
        fn revoke_trust(&self, _: &str) -> bool {
            false
        }
        fn uninstall(&self, _: &str, _: bool) -> bool {
            false
        }
        fn clear_plugin_data(&self, _: &str) -> bool {
            false
        }
        fn uninstall_pending(&self, _: &str) -> bool {
            false
        }
        fn instances(&self, _: &str) -> Vec<PluginInstanceInfo> {
            vec![
                PluginInstanceInfo {
                    instance_id: "inst_a".into(),
                    label: "甲".into(),
                },
                PluginInstanceInfo {
                    instance_id: "inst_b".into(),
                    label: "乙".into(),
                },
            ]
        }
    }

    #[test]
    fn 同步按实例逐个采集并汇总() {
        let invoker = Arc::new(RecordingInvoker::default());
        let service = PluginService::new(
            Some(Arc::new(InstanceHost)),
            Some(invoker.clone()),
            None,
            None,
            Arc::new(Mutex::new(PluginPageState::default())),
        );
        let out = service.sync("p1", "");
        assert_eq!(out["ok"], true);
        assert!(out["message"]
            .as_str()
            .unwrap()
            .contains("已同步 3 个账号，写入 3 项"));
        // 默认实例兜底在前，随后是数据库里的两个实例
        assert_eq!(invoker.seen(), vec!["", "inst_a", "inst_b"]);
    }

    #[test]
    fn 指定实例时只采集该实例() {
        let invoker = Arc::new(RecordingInvoker::default());
        let service = PluginService::new(
            Some(Arc::new(InstanceHost)),
            Some(invoker.clone()),
            None,
            None,
            Arc::new(Mutex::new(PluginPageState::default())),
        );
        let out = service.sync("p1", "inst_b");
        assert_eq!(out["ok"], true);
        assert_eq!(invoker.seen(), vec!["inst_b"]);
    }
}
