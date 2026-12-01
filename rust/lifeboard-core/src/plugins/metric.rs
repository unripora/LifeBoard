//! 指标时间桶聚合（Phase 4.2）。
//!
//! 与 Kotlin `MetricBucketAggregator` 同一口径：区间含今天、按本地日期划分、
//! 周桶以周一为起点、空桶补 0。插件不需要为「按周/月聚合」各写一遍，
//! 保证不同插件的趋势图边界一致。

use chrono::{Datelike, Duration, NaiveDate};

/// 已落库的指标样本。
#[derive(Debug, Clone, PartialEq)]
pub struct MetricSample {
    /// `YYYY-MM-DD`
    pub date: String,
    pub value: f64,
}

/// 聚合时间桶粒度。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MetricBucket {
    Day,
    Week,
    Month,
}

/// 桶内聚合方式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MetricAgg {
    Avg,
    Min,
    Max,
    Sum,
    Count,
}

/// 图表点：桶起点对应的标签与聚合值。
#[derive(Debug, Clone, PartialEq)]
pub struct ChartPoint {
    pub label: String,
    pub value: f64,
}

impl MetricBucket {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_lowercase().as_str() {
            "day" => Some(Self::Day),
            "week" => Some(Self::Week),
            "month" => Some(Self::Month),
            _ => None,
        }
    }
}

impl MetricAgg {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_lowercase().as_str() {
            "avg" => Some(Self::Avg),
            "min" => Some(Self::Min),
            "max" => Some(Self::Max),
            "sum" => Some(Self::Sum),
            "count" => Some(Self::Count),
            _ => None,
        }
    }
}

/// 把按天样本聚合成时间桶序列。
///
/// @param today 调用方传入的本地今天；测试里固定日期，避免跨天抖动
pub fn aggregate(
    samples: &[MetricSample],
    days: u32,
    bucket: MetricBucket,
    agg: MetricAgg,
    today: NaiveDate,
) -> Vec<ChartPoint> {
    if days == 0 {
        return Vec::new();
    }
    let start = today - Duration::days(days as i64 - 1);
    let end = today;

    let mut grouped: std::collections::HashMap<NaiveDate, Vec<f64>> = std::collections::HashMap::new();
    for sample in samples {
        let Ok(date) = NaiveDate::parse_from_str(sample.date.trim(), "%Y-%m-%d") else {
            // 日期解析失败属于脏数据，跳过而不是让整张图消失
            continue;
        };
        if date < start || date > end {
            continue;
        }
        grouped.entry(bucket_key(date, bucket)).or_default().push(sample.value);
    }

    bucket_keys(start, end, bucket)
        .into_iter()
        .map(|key| ChartPoint {
            label: label_of(key, bucket),
            value: reduce(grouped.get(&key).map(|v| v.as_slice()).unwrap_or(&[]), agg),
        })
        .collect()
}

fn bucket_key(date: NaiveDate, bucket: MetricBucket) -> NaiveDate {
    match bucket {
        MetricBucket::Day => date,
        MetricBucket::Week => {
            // 与 Kotlin `previousOrSame(MONDAY)` 一致
            let offset = date.weekday().num_days_from_monday() as i64;
            date - Duration::days(offset)
        }
        MetricBucket::Month => NaiveDate::from_ymd_opt(date.year(), date.month(), 1).unwrap_or(date),
    }
}

fn bucket_keys(start: NaiveDate, end: NaiveDate, bucket: MetricBucket) -> Vec<NaiveDate> {
    let mut keys = Vec::new();
    let mut cursor = match bucket {
        MetricBucket::Day => start,
        MetricBucket::Week => bucket_key(start, MetricBucket::Week),
        MetricBucket::Month => bucket_key(start, MetricBucket::Month),
    };
    loop {
        let beyond = match bucket {
            MetricBucket::Day => cursor > end,
            // 周/月桶的比较基准是「区间末尾所在桶」，避免区间尾部被裁掉
            MetricBucket::Week => cursor > bucket_key(end, MetricBucket::Week),
            MetricBucket::Month => cursor > bucket_key(end, MetricBucket::Month),
        };
        if beyond {
            break;
        }
        keys.push(cursor);
        cursor = match bucket {
            MetricBucket::Day => cursor + Duration::days(1),
            MetricBucket::Week => cursor + Duration::days(7),
            MetricBucket::Month => month_after(cursor),
        };
    }
    keys
}

fn month_after(date: NaiveDate) -> NaiveDate {
    if date.month() == 12 {
        NaiveDate::from_ymd_opt(date.year() + 1, 1, 1).unwrap_or(date)
    } else {
        NaiveDate::from_ymd_opt(date.year(), date.month() + 1, 1).unwrap_or(date)
    }
}

fn reduce(values: &[f64], agg: MetricAgg) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    match agg {
        MetricAgg::Avg => values.iter().sum::<f64>() / values.len() as f64,
        MetricAgg::Min => values.iter().copied().fold(f64::INFINITY, f64::min),
        MetricAgg::Max => values.iter().copied().fold(f64::NEG_INFINITY, f64::max),
        MetricAgg::Sum => values.iter().sum(),
        MetricAgg::Count => values.len() as f64,
    }
}

fn label_of(key: NaiveDate, bucket: MetricBucket) -> String {
    match bucket {
        MetricBucket::Month => format!("{}-{:02}", key.year(), key.month()),
        _ => format!("{:02}-{:02}", key.month(), key.day()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn date(value: &str) -> NaiveDate {
        NaiveDate::parse_from_str(value, "%Y-%m-%d").unwrap()
    }

    #[test]
    fn 周桶以周一为起点且空桶补零() {
        let samples = vec![
            MetricSample { date: "2026-11-23".into(), value: 1.0 }, // 周一
            MetricSample { date: "2026-11-29".into(), value: 3.0 }, // 周日
            MetricSample { date: "2026-11-10".into(), value: 9.0 }, // 区间外
        ];
        let points = aggregate(
            &samples,
            14,
            MetricBucket::Week,
            MetricAgg::Avg,
            date("2026-11-29"),
        );
        assert_eq!(points.len(), 2);
        assert_eq!(points[0].label, "11-16");
        assert_eq!(points[0].value, 0.0);
        assert_eq!(points[1].label, "11-23");
        assert_eq!(points[1].value, 2.0);
    }

    #[test]
    fn 日桶计数与求和只看有值样本() {
        let samples = vec![
            MetricSample { date: "2026-11-29".into(), value: 2.0 },
            MetricSample { date: "2026-11-29".into(), value: 3.0 },
        ];
        let sum = aggregate(&samples, 1, MetricBucket::Day, MetricAgg::Sum, date("2026-11-29"));
        assert_eq!(sum[0].value, 5.0);
        let count = aggregate(&samples, 1, MetricBucket::Day, MetricAgg::Count, date("2026-11-29"));
        assert_eq!(count[0].value, 2.0);
    }

    #[test]
    fn 月桶跨年连续且标签为年月() {
        let points = aggregate(&[], 60, MetricBucket::Month, MetricAgg::Avg, date("2026-01-15"));
        assert_eq!(points.len(), 3);
        assert_eq!(points[0].label, "2025-11");
        assert_eq!(points[2].label, "2026-01");
    }
}
