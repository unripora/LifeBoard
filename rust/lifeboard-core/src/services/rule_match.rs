//! 采集规则匹配引擎（Phase 5.10）。
//!
//! 移植 Kotlin `CaptureRuleMatcher` 的判定顺序：生效时间 → 否定词 → 必含词 → 时间正则。
//! 顺序本身就是防误判设计（「打卡失败」不能被当成打卡），后续通知通道、
//! 无障碍通道与 system_server 回传都复用这一份，不在各端各写一套。

use crate::services::rule_store::CaptureRule;
use crate::services::schedule::{self, RepeatType, ScheduleRule};
use chrono::NaiveDateTime;

/// 一条命中结果，带正则匹配到的时间串便于日志排查。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MatchHit {
    pub source_name: String,
    pub time_text: Option<String>,
}

/// 关键词拆分：逗号/分号（中英文）分隔，去空白、丢空项。
pub fn split_keywords(raw: &str) -> Vec<String> {
    raw.split([',', '，', ';', '；'])
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect()
}

fn lowercase_keywords(raw: &str) -> Vec<String> {
    split_keywords(raw)
        .into_iter()
        .map(|item| item.to_lowercase())
        .collect()
}

/// 规则行 → 生效规则值对象。
pub fn rule_schedule(rule: &CaptureRule) -> ScheduleRule {
    ScheduleRule {
        windows: schedule::decode_windows(&rule.windows),
        start_date: rule.start_date.clone(),
        end_date: rule.end_date.clone(),
        repeat_type: RepeatType::from_name(&rule.repeat_type),
        weekdays: schedule::decode_weekdays(&rule.weekday_mask),
        anchor_day: rule.anchor_day,
        anchor_month: rule.anchor_month,
    }
}

/// 对一条文本跑所有规则，返回命中的规则。
pub fn match_rules(
    rules: &[CaptureRule],
    content: &str,
    now: NaiveDateTime,
) -> Vec<MatchHit> {
    if content.trim().is_empty() || rules.is_empty() {
        return Vec::new();
    }
    let haystack = content.to_lowercase();
    rules
        .iter()
        .filter_map(|rule| {
            if !rule_schedule(rule).is_active(now) {
                return None;
            }
            let excludes = lowercase_keywords(&rule.exclude_keywords);
            if excludes.iter().any(|item| haystack.contains(item)) {
                return None;
            }
            let includes = lowercase_keywords(&rule.include_keywords);
            if !includes.is_empty() && !includes.iter().all(|item| haystack.contains(item)) {
                return None;
            }
            let time_text = if rule.time_regex.trim().is_empty() {
                None
            } else {
                // 正则非法或不匹配都按「不命中」处理，与 Kotlin runCatching 一致
                Some(
                    regex::Regex::new(&rule.time_regex)
                        .ok()
                        .and_then(|compiled| {
                            compiled
                                .find(content)
                                .map(|found| found.as_str().to_string())
                        })?,
                )
            };
            Some(MatchHit {
                source_name: rule.source_name.clone(),
                time_text,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDateTime;

    fn now() -> NaiveDateTime {
        NaiveDateTime::parse_from_str("2026-11-30 09:30", "%Y-%m-%d %H:%M").unwrap()
    }

    fn rule(include: &str, exclude: &str, regex: &str) -> CaptureRule {
        CaptureRule {
            id: 1,
            package_name: "com.demo".to_string(),
            source_name: "CUSTOM_1".to_string(),
            bucket_name: "FLAG".to_string(),
            include_keywords: include.to_string(),
            exclude_keywords: exclude.to_string(),
            time_regex: regex.to_string(),
            window_start_minute: 0,
            window_end_minute: 1440,
            daily_once: true,
            enabled: true,
            created_at: 0,
            windows: "0-1440".to_string(),
            start_date: String::new(),
            end_date: String::new(),
            repeat_type: "DAILY".to_string(),
            weekday_mask: String::new(),
            anchor_day: 1,
            anchor_month: 1,
        }
    }

    #[test]
    fn 关键词拆分兼容中英文分隔符() {
        assert_eq!(
            split_keywords("打卡，签到; 完成 ；"),
            vec!["打卡", "签到", "完成"]
        );
        assert!(split_keywords("  ").is_empty());
    }

    #[test]
    fn 必含词全部出现才命中且大小写无关() {
        let rules = vec![rule("Clock, In", "", "")];
        let hits = match_rules(&rules, "clock in success", now());
        assert_eq!(hits.len(), 1);
        assert!(match_rules(&rules, "clock only", now()).is_empty());
    }

    #[test]
    fn 否定词命中即拦截() {
        let rules = vec![rule("打卡", "失败, 补卡", "")];
        assert!(match_rules(&rules, "打卡失败", now()).is_empty());
        assert_eq!(match_rules(&rules, "今日打卡成功", now()).len(), 1);
    }

    #[test]
    fn 时间正则命中带出时间串且非法正则不命中() {
        let rules = vec![rule("", "", r"\d{2}:\d{2}")];
        let hits = match_rules(&rules, "打卡时间 09:15", now());
        assert_eq!(hits[0].time_text.as_deref(), Some("09:15"));

        let broken = vec![rule("", "", "(")];
        assert!(match_rules(&broken, "打卡时间 09:15", now()).is_empty());
    }

    #[test]
    fn 时段外不生效且空文本不命中() {
        let mut outside = rule("打卡", "", "");
        outside.windows = "600-660".to_string();
        assert!(match_rules(&[outside], "打卡成功", now()).is_empty());

        assert!(match_rules(&[rule("", "", "")], "   ", now()).is_empty());
    }
}
