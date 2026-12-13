//! 插件宿主回调的 JSON 编解码（Phase 6.2b）。
//!
//! 插件契约里的值对象（列表行、安装结果、登录表单、节点树等）类型面很大，
//! 若逐个镜像成 UniFFI Record/Enum，绑定会膨胀到难以维护，且与 Kotlin 的
//! 既有 DTO 形成两份真相。这里统一用 **JSON 字符串**过边界：
//! - Rust 侧把宿主返回的 JSON 解析成 [`crate::platform::plugin`] 的核心类型；
//! - 解析失败一律回落到安全默认（空列表 / 失败态），宿主 bug 不应让桥 panic。
//!
//! 字段命名与 Kotlin `@Serializable` DTO 保持一致（camelCase）。

use crate::platform::plugin::{
    ActionResult, AuthState, CollectOutcome, LoginField, LoginResult, PendingPlugin,
    PluginActionInfo, PluginDatasetConsumptionSummary, PluginDatasetDeclarationSummary, PluginHealth,
    PluginInstallResult, PluginRawGroup, PluginRawPage, PluginSummary, PluginWebPage,
    PluginWebRequest, PluginWebResult, PluginWidgetEntry, RawRecord, PluginInstanceInfo,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

fn from_json_or<T>(text: &str, fallback: T) -> T
where
    T: serde::de::DeserializeOwned,
{
    serde_json::from_str(text).unwrap_or(fallback)
}

// ───────── 列表行 ─────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SummaryJson {
    plugin_id: String,
    display_name: String,
    package_name: String,
    version_name: String,
    archive_name: String,
    #[serde(default)]
    metric_count: i64,
    #[serde(default)]
    trusted: bool,
    #[serde(default)]
    signature_hashes: Vec<String>,
    #[serde(default)]
    needs_login: bool,
    #[serde(default)]
    datasets: Vec<DatasetDeclarationJson>,
    #[serde(default)]
    consumes: Vec<DatasetConsumptionJson>,
    /// manifest `actions`：任务编排可调用的动作目录
    #[serde(default)]
    actions: Vec<ManifestActionJson>,
    /// manifest `logo` 的 data URI；Kotlin 侧已按上限裁剪
    #[serde(default)]
    logo: Option<String>,
    /// 是否声明了沉浸式页面能力（manifest `contract.surfacePage.v1` 或 `web.external`）
    #[serde(default)]
    surface_available: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestActionJson {
    id: String,
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DatasetDeclarationJson {
    key: String,
    schema: i64,
    #[serde(default)]
    display_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DatasetConsumptionJson {
    provider: String,
    key: String,
    schema: i64,
}

impl From<SummaryJson> for PluginSummary {
    fn from(raw: SummaryJson) -> Self {
        Self {
            plugin_id: raw.plugin_id,
            display_name: raw.display_name,
            package_name: raw.package_name,
            version_name: raw.version_name,
            archive_name: raw.archive_name,
            metric_count: raw.metric_count,
            trusted: raw.trusted,
            signature_hashes: raw.signature_hashes,
            needs_login: raw.needs_login,
            datasets: raw
                .datasets
                .into_iter()
                .map(|item| PluginDatasetDeclarationSummary {
                    key: item.key,
                    schema: item.schema,
                    display_name: item.display_name,
                })
                .collect(),
            consumes: raw
                .consumes
                .into_iter()
                .map(|item| PluginDatasetConsumptionSummary {
                    provider: item.provider,
                    key: item.key,
                    schema: item.schema,
                })
                .collect(),
            actions: raw
                .actions
                .into_iter()
                .map(|item| PluginActionInfo { id: item.id, name: item.name })
                .collect(),
            logo: raw.logo,
            surface_available: raw.surface_available,
        }
    }
}

pub fn parse_summaries(text: &str) -> Vec<PluginSummary> {
    from_json_or::<Vec<SummaryJson>>(text, Vec::new())
        .into_iter()
        .map(PluginSummary::from)
        .collect()
}

// ───────── 账号实例 ─────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstanceJson {
    #[serde(default)]
    instance_id: String,
    #[serde(default)]
    label: String,
}

impl From<InstanceJson> for PluginInstanceInfo {
    fn from(raw: InstanceJson) -> Self {
        Self {
            instance_id: raw.instance_id,
            label: raw.label,
        }
    }
}

pub fn parse_instances(text: &str) -> Vec<PluginInstanceInfo> {
    from_json_or::<Vec<InstanceJson>>(text, Vec::new())
        .into_iter()
        .map(PluginInstanceInfo::from)
        .collect()
}

pub fn parse_instance(text: &str) -> Option<PluginInstanceInfo> {
    serde_json::from_str::<InstanceJson>(text)
        .ok()
        .map(PluginInstanceInfo::from)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingJson {
    archive_name: String,
    package_name: String,
    version_name: String,
    #[serde(default)]
    unsigned: bool,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    signature_hashes: Vec<String>,
}

impl From<PendingJson> for PendingPlugin {
    fn from(raw: PendingJson) -> Self {
        Self {
            archive_name: raw.archive_name,
            package_name: raw.package_name,
            version_name: raw.version_name,
            unsigned: raw.unsigned,
            reason: raw.reason,
            signature_hashes: raw.signature_hashes,
        }
    }
}

pub fn parse_pending(text: &str) -> Vec<PendingPlugin> {
    from_json_or::<Vec<PendingJson>>(text, Vec::new())
        .into_iter()
        .map(PendingPlugin::from)
        .collect()
}

// ───────── 安装结果 ─────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallJson {
    kind: String,
    #[serde(default)]
    package_name: Option<String>,
    #[serde(default)]
    version_name: Option<String>,
    #[serde(default)]
    existing_version_name: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

pub fn parse_install_result(text: &str) -> PluginInstallResult {
    let Ok(raw) = serde_json::from_str::<InstallJson>(text) else {
        return PluginInstallResult::Failed {
            reason: "安装结果无法解析".to_string(),
        };
    };
    match raw.kind.as_str() {
        "INSTALLED" => PluginInstallResult::Installed {
            package_name: raw.package_name.unwrap_or_default(),
            version_name: raw.version_name.unwrap_or_default(),
        },
        "CONFLICT" => PluginInstallResult::Conflict {
            package_name: raw.package_name.unwrap_or_default(),
            incoming_version_name: raw.version_name.unwrap_or_default(),
            existing_version_name: raw.existing_version_name.unwrap_or_default(),
        },
        "CANCELLED" => PluginInstallResult::Failed {
            reason: "已取消选择".to_string(),
        },
        _ => PluginInstallResult::Failed {
            reason: raw.message.unwrap_or_else(|| "导入失败".to_string()),
        },
    }
}

// ───────── 健康度 / 登录态 / 采集结果 ─────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HealthJson {
    state: String,
    #[serde(default)]
    message: Option<String>,
}

/// `None` 表示宿主这次问不出来，与「明确健康」区分。
pub fn parse_health(text: Option<String>) -> Option<PluginHealth> {
    let raw = serde_json::from_str::<HealthJson>(text.as_deref()?).ok()?;
    match raw.state.as_str() {
        "HEALTHY" => Some(PluginHealth::Healthy),
        "DEGRADED" => Some(PluginHealth::Degraded {
            message: raw.message.unwrap_or_default(),
        }),
        "BROKEN" => Some(PluginHealth::Broken {
            message: raw.message.unwrap_or_default(),
        }),
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthJson {
    state: String,
    #[serde(default)]
    account_name: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

pub fn parse_auth_state(text: Option<String>) -> Option<AuthState> {
    let raw = serde_json::from_str::<AuthJson>(text.as_deref()?).ok()?;
    match raw.state.as_str() {
        "LOGGED_IN" => Some(AuthState::LoggedIn {
            account_name: raw.account_name,
        }),
        "EXPIRED" => Some(AuthState::Expired {
            message: raw.message,
        }),
        "LOGGED_OUT" => Some(AuthState::LoggedOut),
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CollectJson {
    state: String,
    #[serde(default)]
    written: i64,
    #[serde(default)]
    reason: Option<String>,
}

pub fn parse_collect_outcome(text: &str) -> CollectOutcome {
    let Ok(raw) = serde_json::from_str::<CollectJson>(text) else {
        return CollectOutcome::Failed {
            reason: "采集结果无法解析".to_string(),
        };
    };
    match raw.state.as_str() {
        "SUCCESS" => CollectOutcome::Success {
            written: raw.written,
        },
        "NO_DATA" => CollectOutcome::NoData,
        "NOT_LOGGED_IN" => CollectOutcome::NotLoggedIn,
        _ => CollectOutcome::Failed {
            reason: raw.reason.unwrap_or_else(|| "同步失败".to_string()),
        },
    }
}

// ───────── 登录 / 动作 ─────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FieldJson {
    name: String,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    secret: bool,
    #[serde(default)]
    hint: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginJson {
    state: String,
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    fields: Vec<FieldJson>,
    #[serde(default)]
    captcha_image: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

pub fn parse_login_result(text: &str) -> LoginResult {
    let Ok(raw) = serde_json::from_str::<LoginJson>(text) else {
        return LoginResult::Failure {
            message: "登录结果无法解析".to_string(),
        };
    };
    match raw.state.as_str() {
        "NEED_INPUT" => LoginResult::NeedInput {
            prompt: raw.prompt,
            fields: raw
                .fields
                .into_iter()
                .map(|field| LoginField {
                    name: field.name,
                    display_name: field.display_name,
                    secret: field.secret,
                    hint: field.hint,
                })
                .collect(),
            captcha_image: raw.captcha_image,
        },
        "SUCCESS" => LoginResult::Success,
        _ => LoginResult::Failure {
            message: raw.message.unwrap_or_else(|| "登录失败".to_string()),
        },
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActionJson {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    done: bool,
    #[serde(default)]
    message: Option<String>,
}

pub fn parse_action_result(text: &str) -> ActionResult {
    let Ok(raw) = serde_json::from_str::<ActionJson>(text) else {
        return ActionResult::Failed("动作结果无法解析".to_string());
    };
    if raw.kind == "failed" {
        ActionResult::Failed(raw.message.unwrap_or_else(|| "动作执行失败".to_string()))
    } else if raw.done {
        ActionResult::Done
    } else {
        ActionResult::ShowMessage(raw.message.unwrap_or_default())
    }
}

/// 把登录输入编码成 JSON 对象，交由宿主按字段名取值。
pub fn encode_values(values: &BTreeMap<String, String>) -> String {
    serde_json::to_string(values).unwrap_or_else(|_| "{}".to_string())
}

// ───────── 网页 / 卡片 ─────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WebRequestJson<'a> {
    url: &'a str,
    method: &'a str,
    headers: &'a BTreeMap<String, String>,
    body: Option<&'a str>,
    timeout_ms: Option<i64>,
}

pub fn encode_web_request(request: &PluginWebRequest) -> String {
    serde_json::to_string(&WebRequestJson {
        url: &request.url,
        method: &request.method,
        headers: &request.headers,
        body: request.body.as_deref(),
        timeout_ms: request.timeout_ms,
    })
    .unwrap_or_else(|_| "{}".to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebResultJson {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    status: i64,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    body_base64: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

pub fn parse_web_result(text: &str) -> PluginWebResult {
    let Ok(raw) = serde_json::from_str::<WebResultJson>(text) else {
        return PluginWebResult {
            ok: false,
            status: 0,
            headers: BTreeMap::new(),
            body: String::new(),
            body_base64: None,
            error: Some("网络结果无法解析".to_string()),
        };
    };
    PluginWebResult {
        ok: raw.ok,
        status: raw.status,
        headers: raw.headers,
        body: raw.body,
        body_base64: raw.body_base64,
        error: raw.error,
    }
}

#[derive(Deserialize)]
struct WebPageJson {
    entry: String,
    html: String,
    #[serde(default)]
    external: Option<String>,
    #[serde(default, rename = "packageFingerprint")]
    package_fingerprint: Option<String>,
    #[serde(default, rename = "skinDeclarationDigest")]
    skin_declaration_digest: Option<String>,
    #[serde(default, rename = "surfaceEffects")]
    surface_effects: Option<Value>,
    #[serde(default, rename = "surfaceChrome")]
    surface_chrome: Option<Value>,
    #[serde(default, rename = "httpAllowlist")]
    http_allowlist: Vec<String>,
}

pub fn parse_web_page(text: Option<String>) -> Option<PluginWebPage> {
    let raw = serde_json::from_str::<WebPageJson>(text.as_deref()?).ok()?;
    Some(PluginWebPage {
        entry: raw.entry,
        html: raw.html,
        external: raw.external,
        package_fingerprint: raw.package_fingerprint,
        skin_declaration_digest: raw.skin_declaration_digest,
        surface_effects: raw.surface_effects,
        surface_chrome: raw.surface_chrome,
        http_allowlist: raw.http_allowlist,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WidgetEntryJson {
    plugin_id: String,
    #[serde(default)]
    instance_id: String,
    #[serde(default)]
    instance_label: String,
    plugin_name: String,
    widget_id: String,
    title: String,
    size: String,
}

pub fn parse_widget_entries(text: &str) -> Vec<PluginWidgetEntry> {
    from_json_or::<Vec<WidgetEntryJson>>(text, Vec::new())
        .into_iter()
        .map(|raw| PluginWidgetEntry {
            plugin_id: raw.plugin_id,
            instance_id: raw.instance_id,
            instance_label: raw.instance_label,
            plugin_name: raw.plugin_name,
            widget_id: raw.widget_id,
            title: raw.title,
            size: raw.size,
        })
        .collect()
}

/// 节点树等任意结构：解析失败视为「没有内容」。
pub fn parse_optional_value(text: Option<String>) -> Option<Value> {
    let raw = text?;
    serde_json::from_str::<Value>(&raw).ok()
}

// ───────── 详情页原始数据 ─────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRecordJson {
    timestamp: i64,
    value: f64,
    #[serde(default)]
    detail: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawGroupJson {
    metric_key: String,
    display_name: String,
    unit: String,
    #[serde(default)]
    records: Vec<RawRecordJson>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPageJson {
    #[serde(default)]
    groups: Vec<RawGroupJson>,
    #[serde(default)]
    available_from: Option<String>,
    #[serde(default)]
    available_to: Option<String>,
}

pub fn parse_raw_page(text: &str) -> PluginRawPage {
    let Ok(raw) = serde_json::from_str::<RawPageJson>(text) else {
        return PluginRawPage::default();
    };
    let available = match (raw.available_from, raw.available_to) {
        (Some(from), Some(to)) => Some((from, to)),
        _ => None,
    };
    PluginRawPage {
        groups: raw
            .groups
            .into_iter()
            .map(|group| PluginRawGroup {
                metric_key: group.metric_key,
                display_name: group.display_name,
                unit: group.unit,
                records: group
                    .records
                    .into_iter()
                    .map(|record| RawRecord {
                        timestamp: record.timestamp,
                        value: record.value,
                        detail: record.detail,
                    })
                    .collect(),
            })
            .collect(),
        available,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 列表行按驼峰字段解析() {
        let text = r#"[{"pluginId":"com.demo","displayName":"演示","packageName":"com.demo","versionName":"1.0","archiveName":"demo.jsplugin","metricCount":2,"trusted":true,"signatureHashes":["aa"],"needsLogin":true}]"#;
        let rows = parse_summaries(text);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].plugin_id, "com.demo");
        assert_eq!(rows[0].metric_count, 2);
        assert!(rows[0].needs_login);
    }

    #[test]
    fn 非法列表降级为空() {
        assert!(parse_summaries("{oops").is_empty());
        assert!(parse_pending("null").is_empty());
        assert!(parse_widget_entries("bad").is_empty());
    }

    #[test]
    fn 安装结果三态映射() {
        let installed = parse_install_result(
            r#"{"kind":"INSTALLED","packageName":"com.a","versionName":"1.0"}"#,
        );
        assert!(matches!(installed, PluginInstallResult::Installed { ref package_name, .. } if package_name == "com.a"));

        let conflict = parse_install_result(
            r#"{"kind":"CONFLICT","packageName":"com.a","versionName":"2.0","existingVersionName":"1.0"}"#,
        );
        match conflict {
            PluginInstallResult::Conflict { incoming_version_name, existing_version_name, .. } => {
                assert_eq!(incoming_version_name, "2.0");
                assert_eq!(existing_version_name, "1.0");
            }
            _ => panic!("应为冲突"),
        }

        let failed = parse_install_result(r#"{"kind":"FAILED","message":"包损坏"}"#);
        assert!(matches!(failed, PluginInstallResult::Failed { ref reason } if reason == "包损坏"));
    }

    #[test]
    fn 状态枚举解析与未知回落() {
        assert!(matches!(parse_health(Some(r#"{"state":"HEALTHY"}"#.into())), Some(PluginHealth::Healthy)));
        assert!(parse_health(Some(r#"{"state":"WHAT"}"#.into())).is_none());
        assert!(parse_health(None).is_none());

        assert!(matches!(
            parse_auth_state(Some(r#"{"state":"LOGGED_IN","accountName":"小王"}"#.into())),
            Some(AuthState::LoggedIn { ref account_name }) if account_name.as_deref() == Some("小王")
        ));
        assert!(matches!(
            parse_auth_state(Some(r#"{"state":"LOGGED_OUT"}"#.into())),
            Some(AuthState::LoggedOut)
        ));

        assert!(matches!(parse_collect_outcome(r#"{"state":"SUCCESS","written":3}"#), CollectOutcome::Success { written: 3 }));
        assert!(matches!(parse_collect_outcome(r#"{"state":"NO_DATA"}"#), CollectOutcome::NoData));
        assert!(matches!(parse_collect_outcome("bad"), CollectOutcome::Failed { .. }));
    }

    #[test]
    fn 登录结果与动作解析() {
        let need = parse_login_result(
            r#"{"state":"NEED_INPUT","prompt":"验证码","fields":[{"name":"otp","displayName":"验证码","secret":false,"hint":"6 位"}],"captchaImage":"data:image/png;base64,AA"}"#,
        );
        match need {
            LoginResult::NeedInput { fields, captcha_image, .. } => {
                assert_eq!(fields.len(), 1);
                assert_eq!(fields[0].name, "otp");
                assert!(captcha_image.is_some());
            }
            _ => panic!("应为需要输入"),
        }
        assert!(matches!(parse_login_result(r#"{"state":"SUCCESS"}"#), LoginResult::Success));
        assert!(matches!(parse_login_result(r#"{"state":"FAILURE","message":"密码错"}"#), LoginResult::Failure { .. }));

        assert!(matches!(parse_action_result(r#"{"done":true}"#), ActionResult::Done));
        assert!(matches!(
            parse_action_result(r#"{"done":false,"message":"请稍后"}"#),
            ActionResult::ShowMessage(ref text) if text == "请稍后"
        ));
        assert!(matches!(
            parse_action_result(r#"{"kind":"failed","done":false,"message":"脚本失败"}"#),
            ActionResult::Failed(ref text) if text == "脚本失败"
        ));
        assert!(matches!(parse_action_result("not json"), ActionResult::Failed(_)));
    }

    #[test]
    fn 网络与原始数据解析() {
        let result = parse_web_result(
            r#"{"ok":true,"status":200,"headers":{"content-type":"text/plain"},"body":"hi"}"#,
        );
        assert!(result.ok);
        assert_eq!(result.status, 200);
        assert_eq!(result.headers.get("content-type").map(String::as_str), Some("text/plain"));

        let page = parse_raw_page(
            r#"{"groups":[{"metricKey":"steps","displayName":"步数","unit":"步","records":[{"timestamp":1,"value":2.5,"detail":"d"}]}],"availableFrom":"2026-11-01","availableTo":"2026-11-30"}"#,
        );
        assert_eq!(page.groups.len(), 1);
        assert_eq!(page.groups[0].records[0].value, 2.5);
        assert_eq!(page.available, Some(("2026-11-01".into(), "2026-11-30".into())));

        let request = PluginWebRequest {
            url: "https://example.com".into(),
            method: "POST".into(),
            headers: BTreeMap::from([("x-a".to_string(), "1".to_string())]),
            body: Some("{\"a\":1}".into()),
            timeout_ms: Some(1000),
        };
        let encoded = encode_web_request(&request);
        let parsed: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(parsed["method"], "POST");
        assert_eq!(parsed["headers"]["x-a"], "1");
        assert_eq!(parsed["timeoutMs"], 1000);
    }
}
