//! 插件宿主回调契约（Phase 6.2b）。
//!
//! 与 [`crate::platform::plugin`] 一一对应，但值对象全部走 JSON 字符串：
//! 插件契约类型面大（节点树、登录表单、原始数据），逐个镜像成 UniFFI 类型
//! 会让绑定膨胀，且与 Kotlin 既有 DTO 形成两份真相。JSON 只在这一层出现，
//! 核心业务仍然使用强类型。
//!
//! Kotlin 侧实现这些接口后在构造 [`super::HostPlugins`] 时传入；未传入的
//! 能力保持核心的降级分支（空列表、动作失败、网页不可用），不伪造成功。

use super::plugin_json as json;
use crate::platform::plugin::{
    ActionResult, AuthState, CollectOutcome, LoginResult, PagePurpose, PendingPlugin,
    PluginDetailStore, PluginHealth, PluginHost, PluginInstanceInfo, PluginInstallResult,
    PluginInvoker, PluginRawPage, PluginScope, PluginSummary, PluginWeb, PluginWebPage,
    PluginWebRequest, PluginWebResult,
    PluginWidgetEntry, PluginWidgets,
};
use std::collections::BTreeMap;
use std::sync::Arc;

/// 插件安装与信任（对应 Kotlin `PluginHost`）。
#[uniffi::export(with_foreign)]
pub trait HostPluginHost: Send + Sync {
    fn engine_available(&self) -> bool;
    /// JSON 数组，元素字段见 [`super::plugin_json`]。
    fn refresh_json(&self) -> String;
    fn pending_json(&self) -> String;
    fn broken_json(&self) -> String;
    /// `path` 由文件选择器给出；返回 JSON 安装结果。
    fn install(&self, path: String) -> String;
    fn confirm_overwrite(&self, package_name: String) -> bool;
    fn discard_staged(&self);
    fn trust(&self, package_name: String, signature_hashes: Vec<String>) -> bool;
    fn revoke_trust(&self, plugin_id: String) -> bool;
    fn uninstall(&self, plugin_id: String, clear_data: bool) -> bool;
    fn clear_plugin_data(&self, plugin_id: String) -> bool;
    fn uninstall_pending(&self, archive_name: String) -> bool;
    /// 该插件当前活着的账号实例；JSON 数组，字段 `instanceId` / `label`。
    fn instances_json(&self, plugin_id: String) -> String;
    /// 新建实例；返回单个实例 JSON，失败返回 `null`。
    fn instance_create_json(&self, plugin_id: String, label: String) -> Option<String>;
    fn instance_rename(&self, plugin_id: String, instance_id: String, label: String) -> bool;
    fn instance_delete(&self, plugin_id: String, instance_id: String) -> bool;
}

/// 插件业务调用（对应 Kotlin `PluginInvoker`）。
#[uniffi::export(with_foreign)]
pub trait HostPluginInvoker: Send + Sync {
    /// `null` 表示这次问不出来。
    fn health_json(&self, plugin_id: String, instance_id: String) -> Option<String>;
    fn auth_state_json(&self, plugin_id: String, instance_id: String) -> Option<String>;
    /// 节点树 JSON；`null` 表示插件没有自定义界面。
    fn detail_ui_json(&self, plugin_id: String, instance_id: String) -> Option<String>;
    /// 顶栏卡片数组 JSON；`null` 表示插件没有实现或调用失败。
    fn header_ui_json(&self, plugin_id: String, instance_id: String) -> Option<String>;
    fn collect_now_json(&self, plugin_id: String, instance_id: String) -> String;
    /// `values_json` 是字段名 → 值的 JSON 对象。
    fn login_json(
        &self,
        plugin_id: String,
        instance_id: String,
        intent: String,
        values_json: String,
    ) -> String;
    fn logout(&self, plugin_id: String, instance_id: String);
    fn action_json(
        &self,
        plugin_id: String,
        instance_id: String,
        action_id: String,
        value: Option<String>,
    ) -> String;
    fn submit_session(
        &self,
        plugin_id: String,
        instance_id: String,
        key: String,
        text: String,
    ) -> bool;
}

/// 详情页原始数据（对应 Kotlin `PluginDetailStore`）。
#[uniffi::export(with_foreign)]
pub trait HostPluginDetail: Send + Sync {
    fn raw_records_json(
        &self,
        plugin_id: String,
        instance_id: String,
        from: Option<String>,
        to: String,
    ) -> String;
}

/// 插件网页与受控网络（对应 Kotlin `PluginWebBackend`）。
#[uniffi::export(with_foreign)]
pub trait HostPluginWeb: Send + Sync {
    /// 按用途与实例读取网页入口；`null` 表示没有网页入口。
    ///
    /// `purpose` 为 `surface` 时才允许调用插件运行时钩子，
    /// `budget_ms` 是该次运行时解析的剩余预算（毫秒）。
    /// `route` 是入口带来的站内位置（对应节点 `launchRoute`），为空表示进首页；
    /// 宿主只透传，由插件拼进它返回的地址。
    fn page_json(
        &self,
        plugin_id: String,
        instance_id: String,
        purpose: String,
        budget_ms: u32,
        route: String,
    ) -> Option<String>;
    /// `request_json` 字段与 `PluginWebRequest` 一致。
    fn fetch_json(&self, plugin_id: String, instance_id: String, request_json: String) -> String;
}

/// 插件卡片（对应 Kotlin `PluginWidgetsBackend`）。
#[uniffi::export(with_foreign)]
pub trait HostPluginWidgets: Send + Sync {
    fn list_widgets_json(&self) -> String;
    fn tree_json(
        &self,
        plugin_id: String,
        instance_id: String,
        widget_id: String,
    ) -> Option<String>;
    fn action_json(
        &self,
        plugin_id: String,
        instance_id: String,
        action_id: String,
        value: Option<String>,
    ) -> String;
    fn submit_session(
        &self,
        plugin_id: String,
        instance_id: String,
        key: String,
        text: String,
    ) -> bool;
}

// ───────── 适配器：FFI 契约 → 核心 trait ─────────

pub(crate) struct PluginHostAdapter(pub Arc<dyn HostPluginHost>);

impl PluginHost for PluginHostAdapter {
    fn engine_available(&self) -> bool {
        self.0.engine_available()
    }

    fn refresh(&self) -> Vec<PluginSummary> {
        json::parse_summaries(&self.0.refresh_json())
    }

    fn pending(&self) -> Vec<PendingPlugin> {
        json::parse_pending(&self.0.pending_json())
    }

    fn broken(&self) -> Vec<PendingPlugin> {
        json::parse_pending(&self.0.broken_json())
    }

    fn install(&self, path: &str) -> PluginInstallResult {
        json::parse_install_result(&self.0.install(path.to_string()))
    }

    fn confirm_overwrite(&self, package_name: &str) -> bool {
        self.0.confirm_overwrite(package_name.to_string())
    }

    fn discard_staged(&self) {
        self.0.discard_staged();
    }

    fn trust(&self, package_name: &str, signature_hashes: &[String]) -> bool {
        self.0
            .trust(package_name.to_string(), signature_hashes.to_vec())
    }

    fn revoke_trust(&self, plugin_id: &str) -> bool {
        self.0.revoke_trust(plugin_id.to_string())
    }

    fn uninstall(&self, plugin_id: &str, clear_data: bool) -> bool {
        self.0.uninstall(plugin_id.to_string(), clear_data)
    }

    fn clear_plugin_data(&self, plugin_id: &str) -> bool {
        self.0.clear_plugin_data(plugin_id.to_string())
    }

    fn uninstall_pending(&self, archive_name: &str) -> bool {
        self.0.uninstall_pending(archive_name.to_string())
    }

    fn instances(&self, plugin_id: &str) -> Vec<PluginInstanceInfo> {
        json::parse_instances(&self.0.instances_json(plugin_id.to_string()))
    }

    fn create_instance(&self, plugin_id: &str, label: &str) -> Option<PluginInstanceInfo> {
        self.0
            .instance_create_json(plugin_id.to_string(), label.to_string())
            .map(|text| json::parse_instance(&text))
            .flatten()
    }

    fn rename_instance(&self, plugin_id: &str, instance_id: &str, label: &str) -> bool {
        self.0.instance_rename(
            plugin_id.to_string(),
            instance_id.to_string(),
            label.to_string(),
        )
    }

    fn delete_instance(&self, plugin_id: &str, instance_id: &str) -> bool {
        self.0
            .instance_delete(plugin_id.to_string(), instance_id.to_string())
    }
}

pub(crate) struct PluginInvokerAdapter(pub Arc<dyn HostPluginInvoker>);

impl PluginInvoker for PluginInvokerAdapter {
    fn health(&self, scope: &PluginScope) -> Option<PluginHealth> {
        json::parse_health(self.0.health_json(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
        ))
    }

    fn auth_state(&self, scope: &PluginScope) -> Option<AuthState> {
        json::parse_auth_state(self.0.auth_state_json(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
        ))
    }

    fn detail_ui(&self, scope: &PluginScope) -> Option<serde_json::Value> {
        json::parse_optional_value(self.0.detail_ui_json(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
        ))
    }

    fn header_ui(&self, scope: &PluginScope) -> Option<serde_json::Value> {
        json::parse_optional_value(self.0.header_ui_json(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
        ))
    }

    fn collect_now(&self, scope: &PluginScope) -> CollectOutcome {
        json::parse_collect_outcome(&self.0.collect_now_json(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
        ))
    }

    fn login(
        &self,
        scope: &PluginScope,
        intent: &str,
        values: &BTreeMap<String, String>,
    ) -> LoginResult {
        json::parse_login_result(&self.0.login_json(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
            intent.to_string(),
            json::encode_values(values),
        ))
    }

    fn logout(&self, scope: &PluginScope) {
        self.0
            .logout(scope.plugin_id.clone(), scope.instance_id.clone());
    }

    fn action(&self, scope: &PluginScope, action_id: &str, value: Option<&str>) -> ActionResult {
        json::parse_action_result(&self.0.action_json(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
            action_id.to_string(),
            value.map(str::to_string),
        ))
    }

    fn submit_session(&self, scope: &PluginScope, key: &str, text: &str) -> bool {
        self.0.submit_session(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
            key.to_string(),
            text.to_string(),
        )
    }
}

pub(crate) struct PluginDetailAdapter(pub Arc<dyn HostPluginDetail>);

impl PluginDetailStore for PluginDetailAdapter {
    fn raw_records(&self, scope: &PluginScope, from: Option<&str>, to: &str) -> PluginRawPage {
        json::parse_raw_page(&self.0.raw_records_json(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
            from.map(str::to_string),
            to.to_string(),
        ))
    }
}

pub(crate) struct PluginWebAdapter(pub Arc<dyn HostPluginWeb>);

impl PluginWeb for PluginWebAdapter {
    fn page(&self, plugin_id: &str) -> Option<PluginWebPage> {
        json::parse_web_page(self.0.page_json(
            plugin_id.to_string(),
            String::new(),
            PagePurpose::View.as_str().to_string(),
            0,
            String::new(),
        ))
    }

    fn page_for(
        &self,
        plugin_id: &str,
        instance_id: &str,
        purpose: PagePurpose,
        budget_ms: u32,
    ) -> Option<PluginWebPage> {
        self.page_for_route(plugin_id, instance_id, purpose, budget_ms, "")
    }

    fn page_for_route(
        &self,
        plugin_id: &str,
        instance_id: &str,
        purpose: PagePurpose,
        budget_ms: u32,
        route: &str,
    ) -> Option<PluginWebPage> {
        json::parse_web_page(self.0.page_json(
            plugin_id.to_string(),
            instance_id.to_string(),
            purpose.as_str().to_string(),
            budget_ms,
            route.to_string(),
        ))
    }

    fn fetch(&self, scope: &PluginScope, request: &PluginWebRequest) -> PluginWebResult {
        json::parse_web_result(&self.0.fetch_json(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
            json::encode_web_request(request),
        ))
    }
}

pub(crate) struct PluginWidgetsAdapter(pub Arc<dyn HostPluginWidgets>);

impl PluginWidgets for PluginWidgetsAdapter {
    fn list_widgets(&self) -> Vec<PluginWidgetEntry> {
        json::parse_widget_entries(&self.0.list_widgets_json())
    }

    fn tree(&self, scope: &PluginScope, widget_id: &str) -> Option<serde_json::Value> {
        json::parse_optional_value(self.0.tree_json(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
            widget_id.to_string(),
        ))
    }

    fn action(&self, scope: &PluginScope, action_id: &str, value: Option<&str>) -> ActionResult {
        json::parse_action_result(&self.0.action_json(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
            action_id.to_string(),
            value.map(str::to_string),
        ))
    }

    fn submit_session(&self, scope: &PluginScope, key: &str, text: &str) -> bool {
        self.0.submit_session(
            scope.plugin_id.clone(),
            scope.instance_id.clone(),
            key.to_string(),
            text.to_string(),
        )
    }
}
