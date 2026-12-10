//! 中国法定节假日与调休补班。
//!
//! 数据来自国务院办公厅每年发布的通知，内置为 JSON。只在数据覆盖的年份内
//! 精确判定；缺年份时回退到「周一至周五为工作日」，与既有提醒的口径一致，
//! 不假装知道未来安排。
//!
//! 为什么不用按周末近似的方案：调休日（周末上班）与法定假日（工作日放假）
//! 恰好是用户最容易踩错的场景，「周五放假却跑了任务」比回退更糟。

use chrono::{Datelike, NaiveDate, Weekday};
use serde::Deserialize;
use std::collections::HashSet;
use std::sync::OnceLock;

const DATA: &str = include_str!("holiday_data.json");

#[derive(Debug, Deserialize)]
struct HolidayFile {
    years: Vec<HolidayYear>,
}

#[derive(Debug, Deserialize)]
struct HolidayYear {
    year: i32,
    #[serde(default)]
    holidays: Vec<String>,
    #[serde(default)]
    workdays: Vec<String>,
}

#[derive(Debug, Default)]
struct HolidayTable {
    /// 法定放假日
    holidays: HashSet<NaiveDate>,
    /// 调休补班日（周末上班）
    workdays: HashSet<NaiveDate>,
    covered: HashSet<i32>,
}

fn table() -> &'static HolidayTable {
    static TABLE: OnceLock<HolidayTable> = OnceLock::new();
    TABLE.get_or_init(|| {
        let parsed: HolidayFile = match serde_json::from_str(DATA) {
            Ok(value) => value,
            Err(_) => HolidayFile { years: Vec::new() },
        };
        let mut table = HolidayTable::default();
        for year in parsed.years {
            table.covered.insert(year.year);
            for text in year.holidays {
                if let Some(date) = parse(&text) {
                    table.holidays.insert(date);
                }
            }
            for text in year.workdays {
                if let Some(date) = parse(&text) {
                    table.workdays.insert(date);
                }
            }
        }
        table
    })
}

fn parse(text: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(text.trim(), "%Y-%m-%d").ok()
}

/// 该日期是否法定放假日（周末但需补班的日期不算）。
pub fn is_holiday(date: NaiveDate) -> bool {
    let table = table();
    if table.holidays.contains(&date) {
        return true;
    }
    if table.workdays.contains(&date) {
        return false;
    }
    // 未覆盖年份与普通周末走同一规则：没有调休数据时周末就是假日
    matches!(date.weekday(), Weekday::Sat | Weekday::Sun)
}

/// 该日期是否法定工作日（含调休补班的周末）。
pub fn is_workday(date: NaiveDate) -> bool {
    !is_holiday(date)
}

/// 数据是否覆盖该年份；未覆盖时界面可提示按周末近似。
pub fn covers_year(year: i32) -> bool {
    table().covered.contains(&year)
}

/// 覆盖年份的中文描述，如「2025–2027」。
pub fn covered_years_label() -> String {
    let mut years: Vec<i32> = table().covered.iter().copied().collect();
    years.sort_unstable();
    match (years.first(), years.last()) {
        (Some(first), Some(last)) if first != last => format!("{first}–{last}"),
        (Some(year), _) => year.to_string(),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn date(text: &str) -> NaiveDate {
        parse(text).unwrap()
    }

    #[test]
    fn 法定假日与调休补班按通知判定() {
        // 2026 春节：2/15–2/23 放假，2/14 与 2/28 补班
        assert!(is_holiday(date("2026-02-17")));
        assert!(is_workday(date("2026-02-14")));
        assert!(is_workday(date("2026-02-28")));
        // 2026 元旦：1/1–1/3 放假，1/4（周日）补班
        assert!(is_holiday(date("2026-01-02")));
        assert!(is_workday(date("2026-01-04")));
        // 普通周末
        assert!(is_holiday(date("2026-03-07")));
        assert!(is_workday(date("2026-03-09")));
    }

    #[test]
    fn 覆盖年份按数据判定() {
        assert!(covers_year(2026));
        assert!(covers_year(2027));
        assert!(!covers_year(2035));
    }
}
