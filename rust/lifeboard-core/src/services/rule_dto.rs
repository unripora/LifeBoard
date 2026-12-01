//! 规则页 DTO 组装与保存入参解码（Phase 5.5）。
//!
//! 条件摘要、编辑初值、可选源选项与保存请求的字段读取都集中在这里。
//! 文案与 Kotlin `RulesService` 保持一致，业务服务只做校验与落库。

use crate::services::rule_store::CaptureRule;
use crate::services::schedule::{self, RepeatType, TimeWindow};
use crate::services::source::{CustomSource, MetricBucket};
use serde_json::{json, Value};
use std::collections::BTreeSet;

const MAX_MINUTE: i64 = schedule::MAX_MINUTE;

fn split_keywords(raw: &str) -> Vec<String> {
    raw.split([',', '，', ';', '；'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect()
}

/// 条件摘要，与 Kotlin `summarizeConditions` 一致。
pub(crate) fn condition_summary(rule: &CaptureRule) -> String {
    let mut parts = Vec::new();
    let include = split_keywords(&rule.include_keywords);
    if !include.is_empty() {
        parts.push(format!("含 {}", include.join("、")));
    }
    let exclude = split_keywords(&rule.exclude_keywords);
    if !exclude.is_empty() {
        parts.push(format!("排除 {}", exclude.join("、")));
    }
    if !rule.time_regex.trim().is_empty() {
        parts.push(format!("时间格式 {}", rule.time_regex));
    }
    if parts.is_empty() {
        "该应用的任何内容都计".to_string()
    } else {
        parts.join(" · ")
    }
}

/// 规则可选的源选项（当前只有自建源）。
pub(crate) fn source_option(custom: &CustomSource) -> Value {
    json!({
        "key": custom.key(),
        "displayName": custom.display_name,
        "bucket": custom.bucket.name(),
        "unit": custom.bucket.unit(),
        "isCustom": true,
        "isPlugin": false,
    })
}

/// `rules.edit` 的默认草稿。
pub(crate) fn blank_edit(package_name: &str, sources: &[CustomSource]) -> Value {
    json!({
        "id": 0,
        "packageName": package_name,
        "appLabel": package_name,
        "sourceKey": "",
        "bucket": MetricBucket::Flag.name(),
        "includeKeywords": "",
        "excludeKeywords": "",
        "timeRegex": "",
        "windows": [{ "startMinute": 0, "endMinute": MAX_MINUTE }],
        "startDate": "",
        "endDate": "",
        "repeatType": "DAILY",
        "weekdays": [],
        "anchorDay": 1,
        "anchorMonth": 1,
        "dailyOnce": true,
        "enabled": true,
        "sources": sources.iter().map(source_option).collect::<Vec<_>>(),
        "apps": [],
        "warning": Value::Null,
    })
}

pub(crate) fn opt_string(object: &Value, key: &str, fallback: &str) -> String {
    object
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or(fallback)
        .to_string()
}

pub(crate) fn opt_i64(object: &Value, key: &str, fallback: i64) -> i64 {
    object.get(key).and_then(Value::as_i64).unwrap_or(fallback)
}

pub(crate) fn opt_bool(object: &Value, key: &str, fallback: bool) -> bool {
    object.get(key).and_then(Value::as_bool).unwrap_or(fallback)
}

/// 保存入参里的时段；空数组返回空列表，越界返回错误供「保存失败」包装。
pub(crate) fn request_windows(value: &Value) -> Result<Vec<TimeWindow>, String> {
    let items = match value.get("windows").and_then(Value::as_array) {
        Some(items) if !items.is_empty() => items,
        _ => return Ok(Vec::new()),
    };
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
            if !(0..=MAX_MINUTE).contains(&start) || !(0..=MAX_MINUTE).contains(&end) {
                return Err(format!("时段越界：{start}-{end}"));
            }
            Ok(TimeWindow {
                start_minute: start,
                end_minute: end,
            })
        })
        .collect()
}

pub(crate) fn request_weekdays(value: &Value) -> BTreeSet<i64> {
    value
        .get("weekdays")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_i64)
                .filter(|day| (1..=7).contains(day))
                .collect()
        })
        .unwrap_or_default()
}

/// 规则记录的强类型视角：`windows` 为空时回退旧版单时段字段。
pub(crate) struct CaptureRuleSchedule {
    windows: Vec<TimeWindow>,
    start_date: String,
    end_date: String,
    repeat_type: RepeatType,
    weekdays: BTreeSet<i64>,
    anchor_day: i64,
    anchor_month: i64,
}

impl CaptureRuleSchedule {
    pub(crate) fn of(rule: &CaptureRule) -> Self {
        let mut windows = schedule::decode_windows(&rule.windows);
        if windows.is_empty() {
            windows.push(TimeWindow {
                start_minute: rule.window_start_minute,
                end_minute: rule.window_end_minute.max(rule.window_start_minute),
            });
        }
        Self {
            windows,
            start_date: rule.start_date.clone(),
            end_date: rule.end_date.clone(),
            repeat_type: RepeatType::from_name(&rule.repeat_type),
            weekdays: schedule::decode_weekdays(&rule.weekday_mask),
            anchor_day: rule.anchor_day,
            anchor_month: rule.anchor_month,
        }
    }

    pub(crate) fn summary(&self) -> String {
        let rule = schedule::ScheduleRule {
            windows: self.windows.clone(),
            start_date: self.start_date.clone(),
            end_date: self.end_date.clone(),
            repeat_type: self.repeat_type,
            weekdays: self.weekdays.clone(),
            anchor_day: self.anchor_day,
            anchor_month: self.anchor_month,
        };
        rule.summary()
    }

    pub(crate) fn windows(&self) -> &[TimeWindow] {
        &self.windows
    }

    pub(crate) fn weekdays(&self) -> &BTreeSet<i64> {
        &self.weekdays
    }
}
