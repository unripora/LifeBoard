//! 生效规则值对象（Phase 5.5）。
//!
//! 与 Kotlin `com.lifeboard.core.schedule.ScheduleRule` 同一语义，本轮只迁移
//! 任务编辑与规则页用到的部分：时段/星期的编解码、给人看的一句话摘要。
//! 「此刻是否生效」的判定留给提醒域，避免现在写一份没有调用方的日期逻辑。

use chrono::{Datelike, NaiveDate, NaiveDateTime, Timelike};
use std::collections::BTreeSet;

/// 24:00 用 1440 表示，允许「到当天结束」这种写法。
pub const MAX_MINUTE: i64 = 24 * 60;

/// 一天内的一个时段，单位为「当日第几分钟」。
///
/// `end_minute < start_minute` 表示跨零点（如 22:00–02:00）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TimeWindow {
    pub start_minute: i64,
    pub end_minute: i64,
}

impl TimeWindow {
    /// 全天时段，与 Kotlin `TimeWindow.WHOLE_DAY` 一致。
    pub const WHOLE_DAY: TimeWindow = TimeWindow {
        start_minute: 0,
        end_minute: MAX_MINUTE,
    };

    pub fn cross_midnight(self) -> bool {
        self.end_minute < self.start_minute
    }

    pub fn is_whole_day(self) -> bool {
        self.start_minute == 0 && self.end_minute == MAX_MINUTE
    }

    /// 某一分钟是否落在时段内，与 Kotlin `TimeWindow.contains` 一致。
    /// 跨零点按「22:00–次日 02:00」处理，两端都含。
    pub fn contains(self, minute_of_day: i64) -> bool {
        if self.cross_midnight() {
            minute_of_day >= self.start_minute || minute_of_day <= self.end_minute
        } else {
            (self.start_minute..=self.end_minute).contains(&minute_of_day)
        }
    }

    /// 展示用 `HH:mm–HH:mm`，与 Kotlin `label()` 一致。
    pub fn label(self) -> String {
        format!(
            "{}–{}",
            format_minute(self.start_minute),
            format_minute(self.end_minute)
        )
    }
}

/// 分钟数 → `HH:mm`，越界按 00:00 / 24:00 截断。
pub fn format_minute(minute_of_day: i64) -> String {
    let minute = minute_of_day.clamp(0, MAX_MINUTE);
    format!("{:02}:{:02}", minute / 60, minute % 60)
}

/// 重复周期，与 Kotlin `RepeatType` 的枚举名一致。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepeatType {
    Daily,
    Weekly,
    Monthly,
    Yearly,
    Workday,
    CustomWeekdays,
}

impl RepeatType {
    pub const ALL: [RepeatType; 6] = [
        RepeatType::Daily,
        RepeatType::Weekly,
        RepeatType::Monthly,
        RepeatType::Yearly,
        RepeatType::Workday,
        RepeatType::CustomWeekdays,
    ];

    pub fn name(self) -> &'static str {
        match self {
            RepeatType::Daily => "DAILY",
            RepeatType::Weekly => "WEEKLY",
            RepeatType::Monthly => "MONTHLY",
            RepeatType::Yearly => "YEARLY",
            RepeatType::Workday => "WORKDAY",
            RepeatType::CustomWeekdays => "CUSTOM_WEEKDAYS",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            RepeatType::Daily => "每日",
            RepeatType::Weekly => "每周",
            RepeatType::Monthly => "每月",
            RepeatType::Yearly => "每年",
            RepeatType::Workday => "法定工作日",
            RepeatType::CustomWeekdays => "自定义星期",
        }
    }

    /// 未知值回落到每日，与 Kotlin `RepeatType.fromName` 一致。
    pub fn from_name(name: &str) -> RepeatType {
        Self::ALL
            .into_iter()
            .find(|item| item.name() == name)
            .unwrap_or(RepeatType::Daily)
    }
}

/// 生效规则：日期范围 + 重复周期 + 一天内的多个时段。
#[derive(Debug, Clone)]
pub struct ScheduleRule {
    pub windows: Vec<TimeWindow>,
    pub start_date: String,
    pub end_date: String,
    pub repeat_type: RepeatType,
    pub weekdays: BTreeSet<i64>,
    pub anchor_day: i64,
    pub anchor_month: i64,
}

impl Default for ScheduleRule {
    fn default() -> Self {
        Self {
            windows: vec![TimeWindow::WHOLE_DAY],
            start_date: String::new(),
            end_date: String::new(),
            repeat_type: RepeatType::Daily,
            weekdays: BTreeSet::new(),
            anchor_day: 1,
            anchor_month: 1,
        }
    }
}

impl ScheduleRule {
    /// 指定时刻是否生效，判定顺序与 Kotlin `ScheduleRule.isActive` 一致：
    /// 日期范围 → 重复周期 → 时段。
    pub fn is_active(&self, now: NaiveDateTime) -> bool {
        let date = now.date();
        if !self.is_date_active(date) {
            return false;
        }
        let minute = now.hour() as i64 * 60 + now.minute() as i64;
        self.effective_windows()
            .iter()
            .any(|window| window.contains(minute))
    }

    /// 只看日期是否生效（提醒按日期排期时用，不看时刻）。
    pub fn is_date_active(&self, date: NaiveDate) -> bool {
        self.in_date_range(date) && self.match_repeat(date)
    }

    fn in_date_range(&self, date: NaiveDate) -> bool {
        let current = date.to_string();
        let start = self.start_date.trim();
        let end = self.end_date.trim();
        if !start.is_empty() && current.as_str() < start {
            return false;
        }
        if !end.is_empty() && current.as_str() > end {
            return false;
        }
        true
    }

    fn match_repeat(&self, date: NaiveDate) -> bool {
        let weekday = date.weekday().number_from_monday() as i64;
        match self.repeat_type {
            RepeatType::Daily => true,
            RepeatType::Workday => (1..=5).contains(&weekday),
            // 没勾任何星期时退化为「每天」，避免规则永远不生效且用户看不出原因
            RepeatType::Weekly | RepeatType::CustomWeekdays => {
                self.weekdays.is_empty() || self.weekdays.contains(&weekday)
            }
            RepeatType::Monthly => {
                let target = self.anchor_day.clamp(1, 31);
                date.day() as i64 == target.min(last_day_of_month(date))
            }
            RepeatType::Yearly => {
                let month = self.anchor_month.clamp(1, 12);
                if date.month() as i64 != month {
                    return false;
                }
                let target = self.anchor_day.clamp(1, 31);
                date.day() as i64 == target.min(last_day_of_month(date))
            }
        }
    }

    /// 实际生效的时段：空列表按全天处理，避免「什么都匹配不上」的静默失效。
    pub fn effective_windows(&self) -> Vec<TimeWindow> {
        if self.windows.is_empty() {
            vec![TimeWindow::WHOLE_DAY]
        } else {
            self.windows.clone()
        }
    }

    /// 给人看的一句话摘要，与 Kotlin `summary()` 逐字一致。
    pub fn summary(&self) -> String {
        let repeat = match self.repeat_type {
            RepeatType::CustomWeekdays => self.weekday_label(),
            RepeatType::Weekly => format!(
                "每周{}",
                self.weekdays
                    .iter()
                    .next()
                    .map(|value| weekday_name(*value))
                    .unwrap_or("一")
            ),
            RepeatType::Monthly => format!("每月 {} 日", self.anchor_day),
            RepeatType::Yearly => format!("每年 {} 月 {} 日", self.anchor_month, self.anchor_day),
            other => other.display_name().to_string(),
        };
        let windows = self.effective_windows();
        let spans = if windows.len() == 1 && windows[0].is_whole_day() {
            "全天".to_string()
        } else {
            windows
                .iter()
                .map(|window| window.label())
                .collect::<Vec<_>>()
                .join("、")
        };
        format!("{repeat} · {spans}")
    }

    fn weekday_label(&self) -> String {
        if self.weekdays.is_empty() {
            return "每天".to_string();
        }
        let workdays: BTreeSet<i64> = [1, 2, 3, 4, 5].into_iter().collect();
        let weekend: BTreeSet<i64> = [6, 7].into_iter().collect();
        if self.weekdays == workdays {
            return "工作日".to_string();
        }
        if self.weekdays == weekend {
            return "周末".to_string();
        }
        self.weekdays
            .iter()
            .map(|value| weekday_name(*value))
            .collect::<Vec<_>>()
            .join("、")
    }
}

/// 当月最后一天；「2 月 30 日」这类锚点落到月末，与 Kotlin 一致。
fn last_day_of_month(date: NaiveDate) -> i64 {
    let next = if date.month() == 12 {
        NaiveDate::from_ymd_opt(date.year() + 1, 1, 1)
    } else {
        NaiveDate::from_ymd_opt(date.year(), date.month() + 1, 1)
    };
    next.map(|value| (value - chrono::Duration::days(1)).day() as i64)
        .unwrap_or(28)
}

fn weekday_name(value: i64) -> &'static str {
    let names = [
        "周一", "周二", "周三", "周四", "周五", "周六", "周日",
    ];
    names[(value.clamp(1, 7) - 1) as usize]
}

/// 时段列表 → `"540-570,1080-1110"`；空列表返回空串。
pub fn encode_windows(windows: &[TimeWindow]) -> String {
    windows
        .iter()
        .map(|window| format!("{}-{}", window.start_minute, window.end_minute))
        .collect::<Vec<_>>()
        .join(",")
}

/// `"540-570,1080-1110"` → 时段列表；非法片段丢弃。
pub fn decode_windows(raw: &str) -> Vec<TimeWindow> {
    if raw.trim().is_empty() {
        return Vec::new();
    }
    raw.split(',')
        .filter_map(|part| {
            let segments: Vec<&str> = part.trim().split('-').collect();
            if segments.len() != 2 {
                return None;
            }
            let start = segments[0].trim().parse::<i64>().ok()?;
            let end = segments[1].trim().parse::<i64>().ok()?;
            if !(0..=MAX_MINUTE).contains(&start) || !(0..=MAX_MINUTE).contains(&end) {
                return None;
            }
            Some(TimeWindow {
                start_minute: start,
                end_minute: end,
            })
        })
        .collect()
}

/// 星期集合 → `"1,3,5"`。
pub fn encode_weekdays(days: &BTreeSet<i64>) -> String {
    days.iter()
        .filter(|value| (1..=7).contains(*value))
        .map(|value| value.to_string())
        .collect::<Vec<_>>()
        .join(",")
}

/// `"1,3,5"` → 星期集合。
pub fn decode_weekdays(raw: &str) -> BTreeSet<i64> {
    raw.split(',')
        .filter_map(|part| part.trim().parse::<i64>().ok())
        .filter(|value| (1..=7).contains(value))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn days(values: [i64; 5]) -> BTreeSet<i64> {
        values.into_iter().collect()
    }

    fn date(value: &str) -> NaiveDate {
        NaiveDate::parse_from_str(value, "%Y-%m-%d").unwrap()
    }

    #[test]
    fn 时段编解码往返且丢弃非法片段() {
        let windows = vec![
            TimeWindow {
                start_minute: 540,
                end_minute: 570,
            },
            TimeWindow {
                start_minute: 1080,
                end_minute: 1110,
            },
        ];
        let encoded = encode_windows(&windows);
        assert_eq!(encoded, "540-570,1080-1110");
        assert_eq!(decode_windows(&encoded), windows);
        assert!(decode_windows("").is_empty());
        assert_eq!(decode_windows("0-1440,abc,1-2-3,1500-1600").len(), 1);
    }

    #[test]
    fn 星期编解码往返并过滤越界值() {
        let values: BTreeSet<i64> = [5, 1, 3].into_iter().collect();
        let encoded = encode_weekdays(&values);
        assert_eq!(encoded, "1,3,5");
        let decoded = decode_weekdays("1, 3, 0, 8, 5");
        let expected: BTreeSet<i64> = [1, 3, 5].into_iter().collect();
        assert_eq!(decoded, expected);
    }

    #[test]
    fn 摘要覆盖全天工作日每月每年与多时段() {
        let daily = ScheduleRule::default();
        assert_eq!(daily.summary(), "每日 · 全天");

        let workday = ScheduleRule {
            repeat_type: RepeatType::Workday,
            ..ScheduleRule::default()
        };
        assert_eq!(workday.summary(), "法定工作日 · 全天");

        let monthly = ScheduleRule {
            repeat_type: RepeatType::Monthly,
            anchor_day: 15,
            ..ScheduleRule::default()
        };
        assert_eq!(monthly.summary(), "每月 15 日 · 全天");

        let yearly = ScheduleRule {
            repeat_type: RepeatType::Yearly,
            anchor_month: 3,
            anchor_day: 8,
            ..ScheduleRule::default()
        };
        assert_eq!(yearly.summary(), "每年 3 月 8 日 · 全天");

        let custom = ScheduleRule {
            repeat_type: RepeatType::CustomWeekdays,
            weekdays: days([1, 2, 3, 4, 5]),
            ..ScheduleRule::default()
        };
        assert_eq!(custom.summary(), "工作日 · 全天");

        let windows = ScheduleRule {
            windows: vec![
                TimeWindow {
                    start_minute: 540,
                    end_minute: 570,
                },
                TimeWindow {
                    start_minute: 1080,
                    end_minute: 1110,
                },
            ],
            ..ScheduleRule::default()
        };
        assert_eq!(windows.summary(), "每日 · 09:00–09:30、18:00–18:30");
    }

    #[test]
    fn 生效判定按日期范围周期与时段() {
        let now = |text: &str| {
            chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M").unwrap()
        };
        // 2026-11-30 是周一
        let daily = ScheduleRule::default();
        assert!(daily.is_active(now("2026-11-30 00:00")));
        assert!(daily.is_active(now("2026-11-30 23:59")));

        let workday = ScheduleRule {
            repeat_type: RepeatType::Workday,
            ..ScheduleRule::default()
        };
        assert!(workday.is_active(now("2026-11-30 09:00")));
        assert!(!workday.is_active(now("2026-12-05 09:00")), "周六不应生效");

        let weekly = ScheduleRule {
            repeat_type: RepeatType::CustomWeekdays,
            weekdays: [1, 3].into_iter().collect(),
            ..ScheduleRule::default()
        };
        assert!(weekly.is_active(now("2026-11-30 09:00")));
        assert!(!weekly.is_active(now("2026-12-01 09:00")), "周二未勾选");

        let monthly = ScheduleRule {
            repeat_type: RepeatType::Monthly,
            anchor_day: 31,
            ..ScheduleRule::default()
        };
        // 11 月只有 30 天，31 日落到月末
        assert!(monthly.is_date_active(date("2026-11-30")));
        assert!(!monthly.is_date_active(date("2026-11-29")));

        let yearly = ScheduleRule {
            repeat_type: RepeatType::Yearly,
            anchor_month: 12,
            anchor_day: 5,
            ..ScheduleRule::default()
        };
        assert!(yearly.is_date_active(date("2026-12-05")));
        assert!(!yearly.is_date_active(date("2026-12-06")));

        let windowed = ScheduleRule {
            windows: vec![TimeWindow {
                start_minute: 540,
                end_minute: 570,
            }],
            ..ScheduleRule::default()
        };
        assert!(windowed.is_active(now("2026-11-30 09:00")));
        assert!(!windowed.is_active(now("2026-11-30 09:31")));

        let ranged = ScheduleRule {
            start_date: "2026-12-01".to_string(),
            ..ScheduleRule::default()
        };
        assert!(!ranged.is_date_active(date("2026-11-30")));
        assert!(ranged.is_date_active(date("2026-12-01")));
    }

    #[test]
    fn 跨零点时段两端都算() {
        let window = TimeWindow {
            start_minute: 1320,
            end_minute: 120,
        };
        assert!(window.contains(1320));
        assert!(window.contains(1439));
        assert!(window.contains(0));
        assert!(window.contains(120));
        assert!(!window.contains(600));
    }

    #[test]
    fn 空时段按全天处理() {
        let rule = ScheduleRule {
            windows: Vec::new(),
            ..ScheduleRule::default()
        };
        assert_eq!(rule.effective_windows(), vec![TimeWindow::WHOLE_DAY]);
    }
}
