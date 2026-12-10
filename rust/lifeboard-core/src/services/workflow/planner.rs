//! 时间触发的下一次到点时刻与任务定义校验。
//!
//! 纯函数、无副作用，便于单测。事件触发（JOB_START / JOB_END）不参与时间计算。

use super::dto::{
    WorkflowAction, WorkflowJob, WorkflowTrigger, ACTION_ACTION, ACTION_COLLECT, MATCH_ALL, MATCH_ANY,
    REPEAT_CUSTOM_WEEKDAYS, REPEAT_DAILY, REPEAT_HOLIDAY, REPEAT_ONCE, REPEAT_WORKDAY,
    TRIGGER_JOB_END, TRIGGER_JOB_START, TRIGGER_TIME,
};
use super::holiday;
use chrono::{Datelike, Duration, Local, NaiveDate, NaiveTime, TimeZone};

/// 单个任务最多登记的触发数量，防止闹钟数量失控。
pub const MAX_TRIGGERS: usize = 32;

/// 最多向后找一年，避免非法配置导致死循环。
const SEARCH_DAYS: i64 = 366;
const MINUTES_PER_DAY: i64 = 24 * 60;

/// 当前日期（本地时区，`yyyy-MM-dd`）。
pub fn today(now_ms: i64) -> String {
    match Local.timestamp_millis_opt(now_ms).single() {
        Some(at) => at.date_naive().to_string(),
        None => String::new(),
    }
}

/// 本地日期是否满足触发声明的重复周期。
pub fn matches_repeat(trigger: &WorkflowTrigger, date: NaiveDate) -> bool {
    match trigger.repeat_type.as_str() {
        REPEAT_DAILY => true,
        REPEAT_WORKDAY => holiday::is_workday(date),
        REPEAT_HOLIDAY => holiday::is_holiday(date),
        REPEAT_CUSTOM_WEEKDAYS => {
            let weekday = date.weekday().number_from_monday() as i64;
            trigger.weekdays.is_empty() || trigger.weekdays.contains(&weekday)
        }
        REPEAT_ONCE => trigger.date.trim() == date.to_string(),
        _ => false,
    }
}

/// 计算下一次触发时刻（epoch 毫秒）。
///
/// 返回 `None` 表示：不是时间触发、配置非法、或「只执行一次」已经错过。
pub fn next_trigger_millis(trigger: &WorkflowTrigger, now_ms: i64) -> Option<i64> {
    if trigger.kind != TRIGGER_TIME {
        return None;
    }
    if !(0..MINUTES_PER_DAY).contains(&trigger.time_minute) {
        return None;
    }
    let now = Local.timestamp_millis_opt(now_ms).single()?;
    let time = NaiveTime::from_hms_opt(
        (trigger.time_minute / 60) as u32,
        (trigger.time_minute % 60) as u32,
        0,
    )?;
    let local_millis = |date: NaiveDate| -> Option<i64> {
        let naive = date.and_time(time);
        Local
            .from_local_datetime(&naive)
            .earliest()
            .map(|at| at.timestamp_millis())
    };

    if trigger.repeat_type == REPEAT_ONCE {
        let date = NaiveDate::parse_from_str(trigger.date.trim(), "%Y-%m-%d").ok()?;
        let at = local_millis(date)?;
        return (at > now_ms).then_some(at);
    }

    let start = now.date_naive();
    for offset in 0..=SEARCH_DAYS {
        let date = start + Duration::days(offset);
        if !matches_repeat(trigger, date) {
            continue;
        }
        if let Some(at) = local_millis(date) {
            if at > now_ms {
                return Some(at);
            }
        }
    }
    None
}

/// 校验任务定义；返回给用户看的第一条错误。
pub fn validate(job: &WorkflowJob, now_ms: i64) -> Option<String> {
    if job.name.trim().is_empty() {
        return Some("请填写任务名称".to_string());
    }
    if job.triggers.is_empty() {
        return Some("至少需要一个触发条件".to_string());
    }
    if !matches!(job.match_mode.as_str(), MATCH_ANY | MATCH_ALL) {
        return Some("触发匹配模式不合法".to_string());
    }
    if job.triggers.len() > MAX_TRIGGERS {
        return Some(format!("触发条件最多 {MAX_TRIGGERS} 个"));
    }
    if job.actions.is_empty() {
        return Some("至少需要一个执行项".to_string());
    }
    let today = today(now_ms);
    for trigger in &job.triggers {
        match trigger.kind.as_str() {
            TRIGGER_TIME => {
                if !(0..MINUTES_PER_DAY).contains(&trigger.time_minute) {
                    return Some("触发时间不合法".to_string());
                }
                if !matches!(
                    trigger.repeat_type.as_str(),
                    REPEAT_ONCE | REPEAT_DAILY | REPEAT_WORKDAY | REPEAT_HOLIDAY | REPEAT_CUSTOM_WEEKDAYS
                ) {
                    return Some("重复周期不合法".to_string());
                }
                if trigger.repeat_type == REPEAT_ONCE {
                    let date = NaiveDate::parse_from_str(trigger.date.trim(), "%Y-%m-%d").ok();
                    let Some(date) = date else {
                        return Some("只执行一次时必须选择日期".to_string());
                    };
                    if date.to_string() < today {
                        return Some("只执行一次的日期不能早于今天".to_string());
                    }
                }
                if trigger.repeat_type == REPEAT_CUSTOM_WEEKDAYS {
                    if trigger.weekdays.is_empty() {
                        return Some("自定义重复至少要选一天".to_string());
                    }
                    if trigger.weekdays.iter().any(|day| !(1..=7).contains(day)) {
                        return Some("自定义星期不合法".to_string());
                    }
                }
            }
            TRIGGER_JOB_START | TRIGGER_JOB_END => {
                if trigger.ref_job_id <= 0 {
                    return Some("请选择关联任务".to_string());
                }
                if trigger.ref_job_id == job.id {
                    return Some("不能关联自己".to_string());
                }
            }
            _ => return Some("未知的触发类型".to_string()),
        }
    }
    for action in &job.actions {
        if action.plugin_id.trim().is_empty() {
            return Some("执行项未选择插件".to_string());
        }
        if let Some(problem) = validate_action(action) {
            return Some(problem);
        }
    }
    None
}

fn validate_action(action: &WorkflowAction) -> Option<String> {
    match action.kind.as_str() {
        ACTION_COLLECT => None,
        ACTION_ACTION if action.action_id.trim().is_empty() => {
            Some("调用插件动作时必须选择动作".to_string())
        }
        ACTION_ACTION => None,
        _ => Some("执行项类型不合法".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn at(text: &str) -> i64 {
        Local
            .from_local_datetime(&NaiveDate::parse_from_str(&text[..10], "%Y-%m-%d").unwrap().and_hms_opt(0, 0, 0).unwrap())
            .single()
            .unwrap()
            .timestamp_millis()
    }

    fn trigger(repeat: &str, minute: i64) -> WorkflowTrigger {
        WorkflowTrigger {
            kind: TRIGGER_TIME.to_string(),
            time_minute: minute,
            repeat_type: repeat.to_string(),
            ..WorkflowTrigger::default()
        }
    }

    #[test]
    fn 每日触发取今天或明天的时刻() {
        let now = at("2026-12-09");
        let next = next_trigger_millis(&trigger(REPEAT_DAILY, 480), now).unwrap();
        assert_eq!(today(next), "2026-12-09");
    }

    #[test]
    fn 工作日跳过法定假日并识别调休补班() {
        // 2026-10-01 国庆放假，下一个工作日应为 10-08（10-10 补班）
        let now = at("2026-10-01");
        let next = next_trigger_millis(&trigger(REPEAT_WORKDAY, 480), now).unwrap();
        assert_eq!(today(next), "2026-10-08");
    }

    #[test]
    fn 节假日跳过周末与补班日() {
        // 2026-10-01 本身是法定假日
        let now = at("2026-10-01");
        let next = next_trigger_millis(&trigger(REPEAT_HOLIDAY, 480), now).unwrap();
        assert_eq!(today(next), "2026-10-01");
    }

    #[test]
    fn 只执行一次错过时刻返回空() {
        let now = at("2026-12-09");
        let mut once = trigger(REPEAT_ONCE, 480);
        // 当天 08:00 尚未到点，应返回今天
        once.date = "2026-12-09".to_string();
        assert_eq!(today(next_trigger_millis(&once, now).unwrap()), "2026-12-09");
        once.date = "2026-12-10".to_string();
        assert_eq!(today(next_trigger_millis(&once, now).unwrap()), "2026-12-10");
        // 昨天已错过
        once.date = "2026-12-08".to_string();
        assert!(next_trigger_millis(&once, now).is_none());
    }

    #[test]
    fn 自定义星期按勾选日期推进() {
        let now = at("2026-12-09"); // 周三
        let mut custom = trigger(REPEAT_CUSTOM_WEEKDAYS, 480);
        custom.weekdays = vec![1];
        let next = next_trigger_millis(&custom, now).unwrap();
        assert_eq!(today(next), "2026-12-14");
    }

    #[test]
    fn 校验拒绝未知匹配周期与执行项类型() {
        let now = at("2026-12-09");
        let mut job = WorkflowJob {
            name: "严格验证".to_string(),
            triggers: vec![trigger(REPEAT_DAILY, 480)],
            actions: vec![WorkflowAction {
                kind: ACTION_COLLECT.to_string(),
                plugin_id: "p".to_string(),
                ..WorkflowAction::default()
            }],
            ..WorkflowJob::default()
        };

        job.match_mode = "UNKNOWN".to_string();
        assert!(validate(&job, now).unwrap().contains("匹配模式"));

        job.match_mode = MATCH_ANY.to_string();
        job.triggers[0].repeat_type = "UNKNOWN".to_string();
        assert!(validate(&job, now).unwrap().contains("重复周期"));

        job.triggers[0].repeat_type = REPEAT_DAILY.to_string();
        job.actions[0].kind = "UNKNOWN".to_string();
        assert!(validate(&job, now).unwrap().contains("类型"));
    }

    #[test]
    fn 校验拦截空名称与缺动作() {
        let now = at("2026-12-09");
        let mut job = WorkflowJob::default();
        assert!(validate(&job, now).unwrap().contains("任务名称"));

        job.name = "测试".to_string();
        job.triggers = vec![trigger(REPEAT_DAILY, 480)];
        assert!(validate(&job, now).unwrap().contains("执行项"));

        job.actions = vec![WorkflowAction {
            kind: ACTION_ACTION.to_string(),
            plugin_id: "p".to_string(),
            ..WorkflowAction::default()
        }];
        assert!(validate(&job, now).unwrap().contains("动作"));
    }
}
