//! 同步范围开关。
//!
//! 范围是**本机设置**（D5）：只决定本机导出/接收哪些内容，不写进快照设置段，
//! 因此 A 机关掉某项不会改到 B 机的选择。
//!
//! 存储格式：`sync.scopes` = 逗号分隔的标记，例如 `core,pluginConfig`。
//! 键不存在时回落为 `core`（保持旧版本行为）；键存在但为空表示「什么都不同步」。

use crate::platform::SettingsStore;

/// 本机同步范围。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SyncScopes {
    /// 任务、规则、面板、工作流等核心数据。
    pub core: bool,
    /// 插件账号实例、非密文凭据与「需重登」提示。
    pub plugin_config: bool,
    /// 插件采集的原始条目与查询痕迹。
    pub plugin_data: bool,
    /// 插件包（`.jsplugin`）传输。
    pub plugin_packages: bool,
    /// 数据集总线内容镜像（不含 consumer 游标）。
    pub plugin_datasets: bool,
}

impl Default for SyncScopes {
    fn default() -> Self {
        Self {
            core: true,
            plugin_config: false,
            plugin_data: false,
            plugin_packages: false,
            plugin_datasets: false,
        }
    }
}

impl SyncScopes {
    /// 是否启用了除核心数据以外的任何范围。
    pub fn has_plugin_scopes(&self) -> bool {
        self.plugin_config || self.plugin_data || self.plugin_packages || self.plugin_datasets
    }

    /// 序列化为设置值（固定顺序，便于比较与展示）。
    pub fn to_setting(&self) -> String {
        let mut parts = Vec::new();
        if self.core {
            parts.push(TOKEN_CORE);
        }
        if self.plugin_config {
            parts.push(TOKEN_PLUGIN_CONFIG);
        }
        if self.plugin_data {
            parts.push(TOKEN_PLUGIN_DATA);
        }
        if self.plugin_packages {
            parts.push(TOKEN_PLUGIN_PACKAGES);
        }
        if self.plugin_datasets {
            parts.push(TOKEN_PLUGIN_DATASETS);
        }
        parts.join(",")
    }

    /// 解析设置值；未知标记忽略。
    pub fn parse(raw: &str) -> Self {
        let mut scopes = Self {
            core: false,
            plugin_config: false,
            plugin_data: false,
            plugin_packages: false,
            plugin_datasets: false,
        };
        for token in raw.split(',') {
            match token.trim() {
                TOKEN_CORE => scopes.core = true,
                TOKEN_PLUGIN_CONFIG => scopes.plugin_config = true,
                TOKEN_PLUGIN_DATA => scopes.plugin_data = true,
                TOKEN_PLUGIN_PACKAGES => scopes.plugin_packages = true,
                TOKEN_PLUGIN_DATASETS => scopes.plugin_datasets = true,
                _ => {}
            }
        }
        scopes
    }
}

/// 设置键：`sync.scopes`。
pub const KEY: &str = "sync.scopes";

/// 缺少范围只表示本机忽略，不得把其他设备的范围外行落地或恢复。
pub(super) fn strip(snapshot: &mut super::SyncSnapshot, scopes: SyncScopes) {
    if !scopes.core {
        let tables = &mut snapshot.tables;
        tables.task.clear();
        tables.capture_rule.clear();
        tables.custom_source.clear();
        tables.daily_record.clear();
        tables.metric.clear();
        tables.metric_meta.clear();
        tables.dashboard_tab.clear();
        tables.dashboard_card.clear();
        tables.workflow_job.clear();
        tables.sync_tombstone.clear();
        snapshot.settings.clear();
    }
    if !scopes.plugin_config {
        snapshot.tables.plugin_instance.clear();
        snapshot.tables.plugin_credential.clear();
        snapshot.tables.plugin_credential_hint.clear();
    }
    if !scopes.plugin_data {
        snapshot.tables.plugin_raw_record.clear();
        snapshot.tables.plugin_metric_query.clear();
    }
    if !scopes.plugin_datasets {
        snapshot.tables.plugin_dataset.clear();
        snapshot.tables.plugin_dataset_state.clear();
    }
}

const TOKEN_CORE: &str = "core";
const TOKEN_PLUGIN_CONFIG: &str = "pluginConfig";
const TOKEN_PLUGIN_DATA: &str = "pluginData";
const TOKEN_PLUGIN_PACKAGES: &str = "pluginPackages";
const TOKEN_PLUGIN_DATASETS: &str = "pluginDatasets";

/// 读取本机范围；没有设置存储时按默认值处理。
pub fn read(store: Option<&dyn SettingsStore>) -> SyncScopes {
    let Some(store) = store else {
        return SyncScopes::default();
    };
    if !store.contains(KEY) {
        return SyncScopes::default();
    }
    SyncScopes::parse(&store.get(KEY))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 默认只同步核心数据() {
        assert_eq!(read(None), SyncScopes::default());
    }

    #[test]
    fn 序列化与解析往返() {
        let scopes = SyncScopes {
            core: true,
            plugin_config: true,
            plugin_data: true,
            plugin_packages: false,
            plugin_datasets: true,
        };
        assert_eq!(
            scopes.to_setting(),
            "core,pluginConfig,pluginData,pluginDatasets"
        );
        assert_eq!(SyncScopes::parse(&scopes.to_setting()), scopes);
    }

    #[test]
    fn 未知标记被忽略且空串表示全关() {
        let parsed = SyncScopes::parse("core,unknown");
        assert!(parsed.core);
        assert!(!parsed.has_plugin_scopes());
        let none = SyncScopes::parse("");
        assert!(!none.core && !none.has_plugin_scopes());
    }
}
