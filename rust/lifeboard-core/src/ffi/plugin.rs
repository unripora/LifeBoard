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
    ActionResult, AuthState, CollectOutcome, LoginResult, PendingPlugin, PluginDetailStore,
    PluginHealth, PluginHost, PluginInstallResult, PluginInvoker, PluginRawPage, PluginSummary,
    PluginWeb, PluginWebPage, PluginWebRequest, PluginWebResult, PluginWidgetEntry, PluginWidgets,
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
}

/// 插件业务调用（对应 Kotlin `PluginInvoker`）。
#[uniffi::export(with_foreign)]
pub trait HostPluginInvoker: Send + Sync {
    /// `null` 表示这次问不出来。
    fn health_json(&self, plugin_id: String) -> Option<String>;
    fn auth_state_json(&self, plugin_id: String) -> Option<String>;
    /// 节点树 JSON；`null` 表示插件没有自定义界面。
    fn detail_ui_json(&self, plugin_id: String) -> Option<String>;
    /// 顶栏卡片数组 JSON；`null` 表示插件没有实现或调用失败。
    fn header_ui_json(&self, plugin_id: String) -> Option<String>;
    fn collect_now_json(&self, plugin_id: String) -> String;
    /// `values_json` 是字段名 → 值的 JSON 对象。
    fn login_json(&self, plugin_id: String, intent: String, values_json: String) -> String;
    fn logout(&self, plugin_id: String);
    fn action_json(&self, plugin_id: String, action_id: String, value: Option<String>) -> String;
    fn submit_session(&self, plugin_id: String, key: String, text: String) -> bool;
}

/// 详情页原始数据（对应 Kotlin `PluginDetailStore`）。
#[uniffi::export(with_foreign)]
pub trait HostPluginDetail: Send + Sync {
    fn raw_records_json(&self, plugin_id: String, from: Option<String>, to: String) -> String;
}

/// 插件网页与受控网络（对应 Kotlin `PluginWebBackend`）。
#[uniffi::export(with_foreign)]
pub trait HostPluginWeb: Send + Sync {
    /// `null` 表示没有网页入口。
    fn page_json(&self, plugin_id: String) -> Option<String>;
    /// `request_json` 字段与 `PluginWebRequest` 一致。
    fn fetch_json(&self, plugin_id: String, request_json: String) -> String;
}

/// 插件卡片（对应 Kotlin `PluginWidgetsBackend`）。
#[uniffi::export(with_foreign)]
pub trait HostPluginWidgets: Send + Sync {
    fn list_widgets_json(&self) -> String;
    fn tree_json(&self, plugin_id: String, widget_id: String) -> Option<String>;
    fn action_json(&self, plugin_id: String, action_id: String, value: Option<String>) -> String;
    fn submit_session(&self, plugin_id: String, key: String, text: String) -> bool;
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
}

pub(crate) struct PluginInvokerAdapter(pub Arc<dyn HostPluginInvoker>);

impl PluginInvoker for PluginInvokerAdapter {
    fn health(&self, plugin_id: &str) -> Option<PluginHealth> {
        json::parse_health(self.0.health_json(plugin_id.to_string()))
    }

    fn auth_state(&self, plugin_id: &str) -> Option<AuthState> {
        json::parse_auth_state(self.0.auth_state_json(plugin_id.to_string()))
    }

    fn detail_ui(&self, plugin_id: &str) -> Option<serde_json::Value> {
        json::parse_optional_value(self.0.detail_ui_json(plugin_id.to_string()))
    }

    fn header_ui(&self, plugin_id: &str) -> Option<serde_json::Value> {
        json::parse_optional_value(self.0.header_ui_json(plugin_id.to_string()))
    }

    fn collect_now(&self, plugin_id: &str) -> CollectOutcome {
        json::parse_collect_outcome(&self.0.collect_now_json(plugin_id.to_string()))
    }

    fn login(&self, plugin_id: &str, intent: &str, values: &BTreeMap<String, String>) -> LoginResult {
        json::parse_login_result(&self.0.login_json(
            plugin_id.to_string(),
            intent.to_string(),
            json::encode_values(values),
        ))
    }

    fn logout(&self, plugin_id: &str) {
        self.0.logout(plugin_id.to_string());
    }

    fn action(&self, plugin_id: &str, action_id: &str, value: Option<&str>) -> ActionResult {
        json::parse_action_result(&self.0.action_json(
            plugin_id.to_string(),
            action_id.to_string(),
            value.map(str::to_string),
        ))
    }

    fn submit_session(&self, plugin_id: &str, key: &str, text: &str) -> bool {
        self.0
            .submit_session(plugin_id.to_string(), key.to_string(), text.to_string())
    }
}

pub(crate) struct PluginDetailAdapter(pub Arc<dyn HostPluginDetail>);

impl PluginDetailStore for PluginDetailAdapter {
    fn raw_records(&self, plugin_id: &str, from: Option<&str>, to: &str) -> PluginRawPage {
        json::parse_raw_page(&self.0.raw_records_json(
            plugin_id.to_string(),
            from.map(str::to_string),
            to.to_string(),
        ))
    }
}

pub(crate) struct PluginWebAdapter(pub Arc<dyn HostPluginWeb>);

impl PluginWeb for PluginWebAdapter {
    fn page(&self, plugin_id: &str) -> Option<PluginWebPage> {
        json::parse_web_page(self.0.page_json(plugin_id.to_string()))
    }

    fn fetch(&self, plugin_id: &str, request: &PluginWebRequest) -> PluginWebResult {
        json::parse_web_result(&self.0.fetch_json(
            plugin_id.to_string(),
            json::encode_web_request(request),
        ))
    }
}

pub(crate) struct PluginWidgetsAdapter(pub Arc<dyn HostPluginWidgets>);

impl PluginWidgets for PluginWidgetsAdapter {
    fn list_widgets(&self) -> Vec<PluginWidgetEntry> {
        json::parse_widget_entries(&self.0.list_widgets_json())
    }

    fn tree(&self, plugin_id: &str, widget_id: &str) -> Option<serde_json::Value> {
        json::parse_optional_value(
            self.0
                .tree_json(plugin_id.to_string(), widget_id.to_string()),
        )
    }

    fn action(&self, plugin_id: &str, action_id: &str, value: Option<&str>) -> ActionResult {
        json::parse_action_result(&self.0.action_json(
            plugin_id.to_string(),
            action_id.to_string(),
            value.map(str::to_string),
        ))
    }

    fn submit_session(&self, plugin_id: &str, key: &str, text: &str) -> bool {
        self.0
            .submit_session(plugin_id.to_string(), key.to_string(), text.to_string())
    }
}
