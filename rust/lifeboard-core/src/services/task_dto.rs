//! 任务 DTO 编解码（Phase 5.5）。
//!
//! 契约层与数据库行的互相转换集中在这里：默认值、时段回退、枚举名与
//! `RemindLevel.code` 的映射都只写一份，业务服务只关心校验与落库。

use crate::services::schedule::{self, RepeatType, TimeWindow};
use crate::services::source::MetricBucket;
use crate::services::task_store::TaskRecord;
use serde_json::{json, Value};
use std::collections::BTreeSet;

/// `RemindLevel.code` → 枚举名；未知回 `NONE`。
fn remind_name(code: i64) -> &'static str {
    match code {
        1 => "WEAK",
        2 => "STRONG",
        _ => "NONE",
    }
}

/// 枚举名 → 档位 code；未知取 fallback。
fn remind_code(name: &str, fallback: i64) -> i64 {
    match name {
        "NONE" => 0,
        "WEAK" => 1,
        "STRONG" => 2,
        _ => fallback,
    }
}

fn time_source_name(raw: &str) -> &'static str {
    if raw == "INDEPENDENT" {
        "INDEPENDENT"
    } else {
        "FOLLOW_RULE"
    }
}

/// 量纲 → 前端选择器用的 `BucketDto`。
pub(crate) fn bucket_json(bucket: MetricBucket) -> Value {
    json!({
        "name": bucket.name(),
        "unit": bucket.unit(),
        "label": bucket.label(),
    })
}

/// 新建任务的默认值，逐字段对齐 Kotlin `TaskEditService.defaultDto()`。
pub(crate) fn default_task_dto() -> Value {
    json!({
        "id": 0,
        "title": "",
        "sourceKey": "SCREEN_TIME",
        "bucket": "DURATION_MINUTES",
        "threshold": 30.0,
        "weight": 1.0,
        "remindLevel": "WEAK",
        "doneRemindLevel": "NONE",
        "doneToastEnabled": true,
        "windowOffsetMinutes": 5,
        "ruleId": 0,
        "timeSource": "FOLLOW_RULE",
        "enabled": true,
        "schedule": {
            "windows": [{ "startMinute": 0, "endMinute": schedule::MAX_MINUTE }],
            "startDate": "",
            "endDate": "",
            "repeatType": "DAILY",
            "weekdays": [],
            "anchorDay": 1,
            "anchorMonth": 1,
        },
    })
}

/// 记录 → `TaskDto`；`windows` 为空时回退旧版单时段字段。
pub(crate) fn task_to_dto(record: &TaskRecord) -> Value {
    let mut windows = schedule::decode_windows(&record.windows);
    if windows.is_empty() {
        windows.push(TimeWindow {
            start_minute: record.window_start_minute.clamp(0, schedule::MAX_MINUTE),
            end_minute: record
                .window_end_minute
                .max(record.window_start_minute)
                .clamp(0, schedule::MAX_MINUTE),
        });
    }
    let weekdays: Vec<i64> = schedule::decode_weekdays(&record.weekday_mask)
        .into_iter()
        .collect();
    let windows: Vec<Value> = windows
        .iter()
        .map(|window| {
            json!({ "startMinute": window.start_minute, "endMinute": window.end_minute })
        })
        .collect();
    json!({
        "id": record.id,
        "title": record.title,
        "sourceKey": record.source_type,
        "bucket": record.metric_bucket,
        "threshold": record.threshold,
        "weight": record.weight,
        "remindLevel": remind_name(record.remind_level),
        "doneRemindLevel": remind_name(record.done_remind_level),
        "doneToastEnabled": record.done_toast_enabled,
        "windowOffsetMinutes": record.window_offset_minutes,
        "ruleId": record.rule_id,
        "timeSource": time_source_name(&record.time_source),
        "enabled": record.enabled,
        "schedule": {
            "windows": windows,
            "startDate": record.start_date,
            "endDate": record.end_date,
            "repeatType": RepeatType::from_name(&record.repeat_type).name(),
            "weekdays": weekdays,
            "anchorDay": record.anchor_day,
            "anchorMonth": record.anchor_month,
        },
    })
}

/// `panel.task.save` 的解码结果。
pub(crate) struct TaskDraft {
    pub(crate) id: i64,
    pub(crate) title: String,
    pub(crate) source_key: String,
    pub(crate) bucket: String,
    pub(crate) threshold: f64,
    pub(crate) weight: f64,
    pub(crate) remind_level: String,
    pub(crate) done_remind_level: String,
    pub(crate) done_toast_enabled: bool,
    pub(crate) window_offset_minutes: i64,
    pub(crate) rule_id: i64,
    pub(crate) time_source: String,
    pub(crate) enabled: bool,
    pub(crate) windows: Vec<TimeWindow>,
    pub(crate) start_date: String,
    pub(crate) end_date: String,
    pub(crate) repeat_type: String,
    pub(crate) weekdays: BTreeSet<i64>,
    pub(crate) anchor_day: i64,
    pub(crate) anchor_month: i64,
}

fn read_string(object: &Value, key: &str) -> Result<String, String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("字段 {key} 缺失或类型错误"))
}

fn read_f64(object: &Value, key: &str) -> Result<f64, String> {
    object
        .get(key)
        .and_then(Value::as_f64)
        .ok_or_else(|| format!("字段 {key} 缺失或类型错误"))
}

fn read_i64(object: &Value, key: &str) -> Result<i64, String> {
    object
        .get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("字段 {key} 缺失或类型错误"))
}

fn read_bool(object: &Value, key: &str) -> Result<bool, String> {
    object
        .get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("字段 {key} 缺失或类型错误"))
}

fn read_windows(schedule: &Value) -> Result<Vec<TimeWindow>, String> {
    let items = schedule
        .get("windows")
        .and_then(Value::as_array)
        .ok_or_else(|| "字段 windows 缺失或类型错误".to_string())?;
    items
        .iter()
        .map(|item| {
            let start = item
                .get("startMinute")
                .and_then(Value::as_i64)
                .ok_or_else(|| "时段不合法".to_string())?;
            let end = item
                .get("endMinute")
                .and_then(Value::as_i64)
                .ok_or_else(|| "时段不合法".to_string())?;
            Ok(TimeWindow {
                start_minute: start.clamp(0, schedule::MAX_MINUTE),
                end_minute: end.clamp(0, schedule::MAX_MINUTE),
            })
        })
        .collect()
}

/// `TaskDto` → 草稿；字段缺失或类型错误时返回可展示文案。
pub(crate) fn task_from_dto(object: &Value) -> Result<TaskDraft, String> {
    let schedule_value = object
        .get("schedule")
        .filter(|value| value.is_object())
        .ok_or_else(|| "字段 schedule 缺失或类型错误".to_string())?;
    let weekdays: BTreeSet<i64> = schedule_value
        .get("weekdays")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_i64)
                .filter(|value| (1..=7).contains(value))
                .collect()
        })
        .unwrap_or_default();
    Ok(TaskDraft {
        id: read_i64(object, "id")?,
        title: read_string(object, "title")?,
        source_key: read_string(object, "sourceKey")?,
        bucket: read_string(object, "bucket")?,
        threshold: read_f64(object, "threshold")?,
        weight: read_f64(object, "weight")?,
        remind_level: read_string(object, "remindLevel")?,
        done_remind_level: read_string(object, "doneRemindLevel")?,
        done_toast_enabled: read_bool(object, "doneToastEnabled")?,
        window_offset_minutes: read_i64(object, "windowOffsetMinutes")?,
        rule_id: read_i64(object, "ruleId")?,
        time_source: read_string(object, "timeSource")?,
        enabled: read_bool(object, "enabled")?,
        windows: read_windows(schedule_value)?,
        start_date: read_string(schedule_value, "startDate")?,
        end_date: read_string(schedule_value, "endDate")?,
        repeat_type: read_string(schedule_value, "repeatType")?,
        weekdays,
        anchor_day: read_i64(schedule_value, "anchorDay")?,
        anchor_month: read_i64(schedule_value, "anchorMonth")?,
    })
}

/// `RemindLevel` 名称 → code，供保存映射使用。
pub(crate) fn draft_remind_code(name: &str, fallback: i64) -> i64 {
    remind_code(name, fallback)
}

/// `TimeSource` 名称归一，供保存映射使用。
pub(crate) fn draft_time_source(raw: &str) -> &'static str {
    time_source_name(raw)
}
