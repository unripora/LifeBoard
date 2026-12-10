//! 任务编排的传输模型。
//!
//! 字段与 Web / Kotlin 现有 DTO 保持一致（camelCase），触发条件与执行步骤
//! 在库里以 JSON 数组存储，因此这里同时承担编解码职责。

use serde::{Deserialize, Serialize};

pub const TRIGGER_TIME: &str = "TIME";
pub const TRIGGER_JOB_START: &str = "JOB_START";
pub const TRIGGER_JOB_END: &str = "JOB_END";

pub const REPEAT_ONCE: &str = "ONCE";
pub const REPEAT_DAILY: &str = "DAILY";
pub const REPEAT_WORKDAY: &str = "WORKDAY";
pub const REPEAT_HOLIDAY: &str = "HOLIDAY";
pub const REPEAT_CUSTOM_WEEKDAYS: &str = "CUSTOM_WEEKDAYS";

pub const ACTION_COLLECT: &str = "COLLECT";
pub const ACTION_ACTION: &str = "ACTION";

pub const MATCH_ANY: &str = "ANY";
pub const MATCH_ALL: &str = "ALL";

pub const STATUS_RUNNING: &str = "RUNNING";
pub const STATUS_SUCCESS: &str = "SUCCESS";
pub const STATUS_FAILED: &str = "FAILED";

fn default_trigger_type() -> String {
    TRIGGER_TIME.to_string()
}

fn default_time_minute() -> i64 {
    480
}

fn default_repeat() -> String {
    REPEAT_DAILY.to_string()
}

fn default_match_mode() -> String {
    MATCH_ANY.to_string()
}

fn default_enabled() -> bool {
    true
}

fn default_remind_level() -> i64 {
    1
}

fn default_action_type() -> String {
    ACTION_COLLECT.to_string()
}

/// 一个触发条件。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTrigger {
    /// 稳定序号，保存时按数组下标重排；「且」模式用它记录已满足项
    #[serde(default)]
    pub id: i64,
    #[serde(rename = "type", default = "default_trigger_type")]
    pub kind: String,
    #[serde(default = "default_time_minute")]
    pub time_minute: i64,
    #[serde(default = "default_repeat")]
    pub repeat_type: String,
    #[serde(default)]
    pub weekdays: Vec<i64>,
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub ref_job_id: i64,
}

impl Default for WorkflowTrigger {
    fn default() -> Self {
        Self {
            id: 0,
            kind: default_trigger_type(),
            time_minute: default_time_minute(),
            repeat_type: default_repeat(),
            weekdays: Vec::new(),
            date: String::new(),
            ref_job_id: 0,
        }
    }
}

/// 一条执行步骤。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowAction {
    #[serde(rename = "type", default = "default_action_type")]
    pub kind: String,
    #[serde(default)]
    pub plugin_id: String,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub action_id: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub title: String,
}

impl Default for WorkflowAction {
    fn default() -> Self {
        Self {
            kind: default_action_type(),
            plugin_id: String::new(),
            instance_id: String::new(),
            action_id: String::new(),
            value: String::new(),
            title: String::new(),
        }
    }
}

/// 一个编排任务。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowJob {
    #[serde(default)]
    pub id: i64,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default = "default_match_mode")]
    pub match_mode: String,
    #[serde(default)]
    pub triggers: Vec<WorkflowTrigger>,
    #[serde(default)]
    pub actions: Vec<WorkflowAction>,
    #[serde(default = "default_remind_level")]
    pub remind_level: i64,
    #[serde(default)]
    pub finish_remind_level: i64,
}

impl Default for WorkflowJob {
    fn default() -> Self {
        Self {
            id: 0,
            name: String::new(),
            enabled: true,
            match_mode: default_match_mode(),
            triggers: Vec::new(),
            actions: Vec::new(),
            remind_level: default_remind_level(),
            finish_remind_level: 0,
        }
    }
}

/// 插件动作目录项（manifest `actions`）。
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowActionOption {
    pub id: String,
    pub name: String,
}

/// 插件账号实例（编辑页可选）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowInstanceOption {
    pub instance_id: String,
    pub label: String,
}

/// 编辑页可选的插件。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowPluginOption {
    pub plugin_id: String,
    pub display_name: String,
    pub trusted: bool,
    #[serde(default)]
    pub instances: Vec<WorkflowInstanceOption>,
    #[serde(default)]
    pub actions: Vec<WorkflowActionOption>,
}

/// 一次运行记录。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRun {
    pub id: i64,
    pub job_id: i64,
    #[serde(default)]
    pub job_name: String,
    pub trigger_kind: String,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub status: String,
    pub message: String,
}

/// 「且」模式的本轮状态：日期 + 已满足的触发 id。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SatisfiedState {
    pub date: String,
    #[serde(default)]
    pub ids: Vec<i64>,
}

impl SatisfiedState {
    pub fn encode(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| "{}".to_string())
    }

    pub fn decode(raw: &str) -> Option<Self> {
        serde_json::from_str(raw).ok()
    }
}

/// 触发/执行列表与 JSON 的编解码；脏数据回退为空列表，不让一条坏行卡住整页。
pub fn encode_triggers(triggers: &[WorkflowTrigger]) -> String {
    serde_json::to_string(triggers).unwrap_or_else(|_| "[]".to_string())
}

pub fn decode_triggers(raw: &str) -> Vec<WorkflowTrigger> {
    serde_json::from_str(raw).unwrap_or_default()
}

pub fn encode_actions(actions: &[WorkflowAction]) -> String {
    serde_json::to_string(actions).unwrap_or_else(|_| "[]".to_string())
}

pub fn decode_actions(raw: &str) -> Vec<WorkflowAction> {
    serde_json::from_str(raw).unwrap_or_default()
}
