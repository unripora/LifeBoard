//! 图表卡读数（`panel.chart.data` / `panel.chart.sources` / `panel.metric.sources`）。
//!
//! 与 Kotlin `ChartCardService` / `ChartQueryService` 同一口径：
//! - 缺失日期不补 0，只给真实点位；X 轴按「首末有数据日期」铺满日历。
//! - 内置序列（得分/完成率/连击等）从 `daily_record` 重算，不写 `metric` 表。
//! - 源或指标不存在时返回 `SOURCE_UNAVAILABLE`，窗口内无数据返回 `NO_DATA`，
//!   配置解不出来返回 `CONFIG_ERROR`，三者让界面说不同的话。

use crate::db::Db;
use crate::services::dashboard::DashboardService;
use crate::services::task_store::{self, TaskRecord};
use chrono::{Datelike, Duration, Local, NaiveDate};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};

const DEFAULT_TIME_WINDOW: i64 = 30;
const DEFAULT_TOP_N: i64 = 5;

struct SeriesConfig {
    source_key: String,
    metric_key: String,
    label: String,
    unit: String,
    axis: String,
    task_id: Option<i64>,
}

struct ChartConfig {
    title: String,
    chart_type: String,
    series: Vec<SeriesConfig>,
    days: i64,
    show_legend: bool,
    category_source: Option<String>,
    top_n: Option<i64>,
    density: String,
}

enum SeriesStatus {
    Ok,
    NoData,
    SourceUnavailable(String),
    Partial(String),
}

struct Series {
    label: String,
    unit: String,
    points: Vec<(String, f64)>,
    status: SeriesStatus,
}

fn text(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
}

fn number(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(item)) => item.as_i64().or_else(|| item.as_f64().map(|v| v as i64)),
        Some(Value::String(item)) => item.trim().parse().ok(),
        _ => None,
    }
}

/// 解析 `configJson`；不认识的版本/类型/缺字段都按「配置损坏」处理。
fn decode(raw: Option<&str>) -> Option<ChartConfig> {
    let raw = raw?.trim();
    if raw.is_empty() {
        return None;
    }
    let object: Map<String, Value> = serde_json::from_str(raw).ok()?;
    let version = number(object.get("v")).unwrap_or(0);
    if version > 3 {
        return None;
    }
    let chart_type = text(object.get("type"))?;
    if !matches!(
        chart_type.as_str(),
        "LINE" | "COLUMN" | "AREA" | "SCATTER" | "PIE" | "RING" | "HEATMAP"
    ) {
        return None;
    }
    let mut series = Vec::new();
    if let Some(items) = object.get("series").and_then(Value::as_array) {
        for item in items {
            let source_key = text(item.get("source"));
            let metric_key = text(item.get("metric"));
            let (Some(source_key), Some(metric_key)) = (source_key, metric_key) else {
                continue;
            };
            series.push(SeriesConfig {
                label: text(item.get("label")).unwrap_or_else(|| metric_key.clone()),
                unit: text(item.get("unit")).unwrap_or_default(),
                axis: if text(item.get("axis")).as_deref() == Some("RIGHT") {
                    "RIGHT".to_string()
                } else {
                    "LEFT".to_string()
                },
                task_id: number(item.get("taskId")).filter(|value| *value > 0),
                source_key,
                metric_key,
            });
        }
    }
    let days = number(object.get("timeWindow")).unwrap_or(DEFAULT_TIME_WINDOW);
    Some(ChartConfig {
        title: text(object.get("title")).unwrap_or_default(),
        chart_type,
        series,
        days,
        show_legend: object
            .get("showLegend")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        category_source: text(object.get("categorySource")),
        top_n: number(object.get("topN")).filter(|value| *value > 0),
        density: if text(object.get("density")).as_deref() == Some("COMPACT") {
            "COMPACT".to_string()
        } else {
            "COMFORTABLE".to_string()
        },
    })
}

fn display_title(config: &ChartConfig) -> String {
    if !config.title.trim().is_empty() {
        return config.title.trim().to_string();
    }
    match config.chart_type.as_str() {
        "LINE" => "折线图",
        "COLUMN" => "柱状图",
        "AREA" => "面积图",
        "SCATTER" => "散点图",
        "PIE" => "饼图",
        "RING" => "环形进度",
        _ => "热力图",
    }
    .to_string()
}

/// 一次读整页图表卡；单张失败折进自己的 `state`，不拖垮整页。
pub fn data(db: &Db, tab_id: &str) -> Result<Value, String> {
    let cards = DashboardService::new(db).cards(tab_id)?;
    let today = Local::now().date_naive();
    let mut out = Map::new();
    for card in cards.iter().filter(|card| card.card_type == "CHART") {
        out.insert(
            card.card_id.clone(),
            read_card(db, &card.card_id, card.config_json.as_deref(), today),
        );
    }
    Ok(Value::Object(out))
}

fn read_card(db: &Db, card_id: &str, raw: Option<&str>, today: NaiveDate) -> Value {
    let Some(config) = decode(raw) else {
        return json!({
            "cardId": card_id,
            "state": "CONFIG_ERROR",
            "chartType": "LINE",
            "title": "",
            "density": "COMFORTABLE",
            "configError": true,
            "model": Value::Null,
            "categories": Value::Null,
            "ringTarget": Value::Null,
            "message": "图表配置已损坏，请重新配置这张卡",
        });
    };
    let mut base = json!({
        "cardId": card_id,
        "chartType": config.chart_type,
        "title": display_title(&config),
        "density": config.density,
        "configError": false,
        "categories": Value::Null,
        "ringTarget": Value::Null,
    });

    if config.chart_type == "PIE" {
        let (slices, status) = pie_slices(
            db,
            config.category_source.as_deref().unwrap_or(""),
            config.top_n.unwrap_or(DEFAULT_TOP_N),
            config.days,
            today,
        );
        let (state, message) = match status {
            SeriesStatus::Ok => ("OK", Value::Null),
            SeriesStatus::NoData => ("NO_DATA", json!("所选时间窗内没有分类数据")),
            SeriesStatus::SourceUnavailable(reason) => ("SOURCE_UNAVAILABLE", json!(reason)),
            SeriesStatus::Partial(reason) => ("OK", json!(reason)),
        };
        base["state"] = json!(state);
        base["message"] = message;
        base["model"] = Value::Null;
        base["categories"] = Value::Array(slices);
        return base;
    }

    let requested: Vec<&SeriesConfig> = if config.chart_type == "HEATMAP" || config.chart_type == "RING" {
        config.series.iter().take(1).collect()
    } else {
        config.series.iter().collect()
    };
    let loaded: Vec<Series> = requested
        .iter()
        .map(|series| read_series(db, series, config.days, today))
        .collect();
    let ring_target = if config.chart_type == "RING" {
        requested
            .first()
            .and_then(|series| ring_target(db, &series.source_key, &series.metric_key))
    } else {
        None
    };
    let model = build_model(&requested, &loaded, config.show_legend);
    let (state, message) = status_of(&config, &loaded, &model);
    base["state"] = json!(state);
    base["message"] = message;
    base["model"] = model;
    base["ringTarget"] = ring_target.map(Value::from).unwrap_or(Value::Null);
    base
}

fn status_of(config: &ChartConfig, loaded: &[Series], model: &Value) -> (&'static str, Value) {
    if config.series.is_empty() {
        return ("NO_DATA", json!("所选时间窗内没有可显示的数据"));
    }
    if loaded.is_empty() || loaded.iter().all(|item| item.points.is_empty()) {
        return ("NO_DATA", json!("所选时间窗内没有可显示的数据"));
    }
    if model["series"].as_array().map(|items| items.is_empty()).unwrap_or(true) {
        let warning = model["warnings"]
            .as_array()
            .and_then(|items| items.first())
            .and_then(Value::as_str)
            .unwrap_or("所选时间窗内没有可显示的数据");
        return ("NO_DATA", json!(warning));
    }
    ("OK", Value::Null)
}

/// 一条配置序列：内置键走重算，其余查 `metric` 表。
fn read_series(db: &Db, config: &SeriesConfig, days: i64, today: NaiveDate) -> Series {
    if let Some(builtin) = config.metric_key.strip_prefix("BUILTIN_") {
        return read_builtin(db, builtin, config, days, today);
    }
    let (from, to) = window(days, today);
    let bucket = if is_bucket(&config.metric_key) {
        config.metric_key.clone()
    } else {
        match bucket_of(db, &config.source_key) {
            Some(bucket) => bucket,
            None => {
                return Series {
                    label: config.label.clone(),
                    unit: config.unit.clone(),
                    points: Vec::new(),
                    status: SeriesStatus::SourceUnavailable("数据源或指标已不存在".to_string()),
                }
            }
        }
    };
    let mut points = metric_range(db, &config.source_key, &bucket, &from, &to);
    points.sort_by(|left, right| left.0.cmp(&right.0));
    let status = if points.is_empty() {
        SeriesStatus::NoData
    } else {
        SeriesStatus::Ok
    };
    Series {
        label: config.label.clone(),
        unit: config.unit.clone(),
        points,
        status,
    }
}

fn is_bucket(name: &str) -> bool {
    matches!(
        name,
        "DURATION_MINUTES" | "STEPS" | "SLEEP_MINUTES" | "COUNT" | "FLAG"
    )
}

fn window(days: i64, today: NaiveDate) -> (String, String) {
    let days = days.clamp(1, 3660);
    let start = today - Duration::days(days - 1);
    (start.to_string(), today.to_string())
}

fn bucket_of(db: &Db, source: &str) -> Option<String> {
    db.with_writer(|conn| -> Result<Option<String>, String> {
        if let Ok(bucket) = conn.query_row(
            "SELECT bucket FROM metric_meta WHERE sourceType = ?",
            [source],
            |row| row.get::<_, String>(0),
        ) {
            return Ok(Some(bucket));
        }
        Ok(conn
            .query_row(
                "SELECT bucket FROM metric WHERE sourceType = ? LIMIT 1",
                [source],
                |row| row.get::<_, String>(0),
            )
            .ok())
    })
    .unwrap_or(None)
}

fn metric_range(db: &Db, source: &str, bucket: &str, from: &str, to: &str) -> Vec<(String, f64)> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT date,value FROM metric \
                 WHERE sourceType = ? AND bucket = ? AND date BETWEEN ? AND ? ORDER BY date ASC",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![source, bucket, from, to], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?))
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
    .unwrap_or_default()
}

fn read_builtin(db: &Db, key: &str, config: &SeriesConfig, days: i64, today: NaiveDate) -> Series {
    let (from, to) = window(days, today);
    let mut points: Vec<(String, f64)> = Vec::new();
    let mut label = config.label.clone();
    let mut unit = config.unit.clone();
    let mut status = SeriesStatus::NoData;

    let tasks = task_store::list_tasks(db).unwrap_or_default();
    match key {
        "DAILY_SCORE" | "COMPLETION_RATE" | "DONE_TASK_COUNT" => {
            label = match key {
                "DAILY_SCORE" => "每日得分".to_string(),
                "COMPLETION_RATE" => "每日完成率".to_string(),
                _ => "完成待办数".to_string(),
            };
            unit = match key {
                "DAILY_SCORE" => "分".to_string(),
                "COMPLETION_RATE" => "%".to_string(),
                _ => "条".to_string(),
            };
            let records = task_store::records_in_range(db, &from, &to).unwrap_or_default();
            let weights: HashMap<i64, f64> =
                tasks.iter().map(|task| (task.id, task.weight)).collect();
            // (completed, weight, score)
            let mut by_date: BTreeMap<String, Vec<(bool, f64, f64)>> = BTreeMap::new();
            for row in &records {
                let weight = weights.get(&row.task_id).copied().unwrap_or(0.0);
                by_date
                    .entry(row.date.clone())
                    .or_default()
                    .push((row.completed, weight, row.score));
            }
            for (date, rows) in by_date {
                let value = match key {
                    "DAILY_SCORE" => rows.iter().map(|(_, _, score)| *score).sum::<f64>(),
                    "COMPLETION_RATE" => {
                        let total: f64 = rows.iter().map(|(_, weight, _)| *weight).sum();
                        if total <= 0.0 {
                            continue;
                        }
                        let done: f64 = rows
                            .iter()
                            .filter(|(completed, _, _)| *completed)
                            .map(|(_, weight, _)| *weight)
                            .sum();
                        done / total * 100.0
                    }
                    _ => rows.iter().filter(|(completed, _, _)| *completed).count() as f64,
                };
                points.push((date, value));
            }
        }
        "STREAK" | "RULE_COMPLETION" => {
            let Some(task_id) = config.task_id else {
                return Series {
                    label: if key == "STREAK" { "连击走势" } else { "规则完成率" }.to_string(),
                    unit: if key == "STREAK" { "天" } else { "%" }.to_string(),
                    points: Vec::new(),
                    status: SeriesStatus::SourceUnavailable("未指定任务".to_string()),
                };
            };
            let Some(task) = tasks.iter().find(|task| task.id == task_id) else {
                return Series {
                    label: config.label.clone(),
                    unit: config.unit.clone(),
                    points: Vec::new(),
                    status: SeriesStatus::SourceUnavailable("任务已不存在".to_string()),
                };
            };
            let records = task_store::records_in_range(db, &from, &to).unwrap_or_default();
            if key == "RULE_COMPLETION" {
                label = format!("{} · 完成率", task.title);
                unit = "%".to_string();
                for row in records.iter().filter(|row| row.task_id == task_id) {
                    points.push((row.date.clone(), if row.completed { 100.0 } else { 0.0 }));
                }
            } else {
                label = format!("{} · 连击", task.title);
                unit = "天".to_string();
                let by_date: HashMap<String, bool> = records
                    .iter()
                    .filter(|row| row.task_id == task_id)
                    .map(|row| (row.date.clone(), row.completed))
                    .collect();
                let mut current = 0i64;
                let mut cursor = NaiveDate::parse_from_str(&from, "%Y-%m-%d").ok();
                let end = NaiveDate::parse_from_str(&to, "%Y-%m-%d").ok();
                if let (Some(mut cursor), Some(end)) = (cursor.take(), end) {
                    while cursor <= end {
                        let date = cursor.to_string();
                        match by_date.get(&date) {
                            None => current = 0,
                            Some(true) => {
                                current += 1;
                                points.push((date.clone(), current as f64));
                            }
                            Some(false) => {
                                current = 0;
                                points.push((date.clone(), 0.0));
                            }
                        }
                        cursor += Duration::days(1);
                    }
                }
            }
        }
        "MANUAL_MARK_COUNT" => {
            label = "手动打卡次数".to_string();
            unit = "次".to_string();
            let counts = manual_counts(db, &from, &to);
            for (date, (manual, unknown)) in counts {
                points.push((date, manual as f64));
                if unknown > 0 {
                    status = SeriesStatus::Partial("部分历史记录来源不可考，实际次数可能更多".to_string());
                }
            }
        }
        other => {
            return Series {
                label: config.label.clone(),
                unit: config.unit.clone(),
                points: Vec::new(),
                status: SeriesStatus::SourceUnavailable(format!("未知内置序列：{other}")),
            }
        }
    }
    points.sort_by(|left, right| left.0.cmp(&right.0));
    if !matches!(status, SeriesStatus::Partial(_)) {
        status = if points.is_empty() {
            SeriesStatus::NoData
        } else {
            SeriesStatus::Ok
        };
    }
    Series {
        label,
        unit,
        points,
        status,
    }
}

fn manual_counts(db: &Db, from: &str, to: &str) -> BTreeMap<String, (i64, i64)> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT date, origin, count(*) FROM daily_record \
                 WHERE date BETWEEN ? AND ? GROUP BY date, origin",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![from, to], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        let mut out: BTreeMap<String, (i64, i64)> = BTreeMap::new();
        for row in rows.flatten() {
            let entry = out.entry(row.0).or_insert((0, 0));
            if row.1 == "MANUAL" {
                entry.0 += row.2;
            } else if row.1 == "UNKNOWN" {
                entry.1 += row.2;
            }
        }
        Ok(out)
    })
    .unwrap_or_default()
}

fn ring_target(db: &Db, source_key: &str, metric_key: &str) -> Option<f64> {
    if source_key.is_empty() {
        return None;
    }
    let tasks = task_store::list_tasks(db).ok()?;
    let matched: Vec<&TaskRecord> = tasks
        .iter()
        .filter(|task| {
            task.source_type == source_key
                && (metric_key.is_empty() || task.metric_bucket == metric_key)
        })
        .collect();
    if matched.is_empty() {
        return None;
    }
    let mut thresholds: Vec<f64> = matched
        .iter()
        .map(|task| task.threshold)
        .filter(|value| *value > 0.0)
        .collect();
    thresholds.sort_by(|left, right| left.partial_cmp(right).unwrap_or(std::cmp::Ordering::Equal));
    thresholds.dedup_by(|left, right| (*left - *right).abs() < f64::EPSILON);
    if thresholds.len() == 1 {
        thresholds.first().copied()
    } else {
        None
    }
}

fn pie_slices(
    db: &Db,
    source_key: &str,
    top_n: i64,
    days: i64,
    today: NaiveDate,
) -> (Vec<Value>, SeriesStatus) {
    if source_key != "app_usage" {
        return (
            Vec::new(),
            SeriesStatus::SourceUnavailable("不支持的分类数据源".to_string()),
        );
    }
    let (from, to) = window(days, today);
    let rows = db
        .with_writer(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT packageName,label,SUM(minutes) FROM app_usage \
                     WHERE date BETWEEN ? AND ? GROUP BY packageName,label",
                )
                .map_err(|error| error.to_string())?;
            let rows = stmt
                .query_map(rusqlite::params![from, to], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, f64>(2)?,
                    ))
                })
                .map_err(|error| error.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())
        })
        .unwrap_or_default();
    let mut positive: Vec<(String, String, f64)> = rows
        .into_iter()
        .filter(|(_, _, value)| *value > 0.0)
        .collect();
    positive.sort_by(|left, right| right.2.partial_cmp(&left.2).unwrap_or(std::cmp::Ordering::Equal));
    if positive.is_empty() {
        return (Vec::new(), SeriesStatus::NoData);
    }
    let limit = top_n.max(1) as usize;
    let mut slices: Vec<Value> = positive
        .iter()
        .take(limit)
        .map(|(key, label, value)| {
            json!({
                "label": if label.trim().is_empty() { key.clone() } else { label.clone() },
                "value": value,
            })
        })
        .collect();
    if positive.len() > limit {
        let other: f64 = positive.iter().skip(limit).map(|item| item.2).sum();
        slices.push(json!({ "label": "其他", "value": other }));
    }
    (slices, SeriesStatus::Ok)
}

fn build_model(requested: &[&SeriesConfig], loaded: &[Series], show_legend: bool) -> Value {
    let mut warnings: Vec<String> = Vec::new();
    let mut dates: BTreeSet<String> = BTreeSet::new();
    for series in loaded {
        for (date, _) in &series.points {
            dates.insert(date.clone());
        }
    }
    let mut left_unit: Option<String> = None;
    let mut right_unit: Option<String> = None;
    let mut placed: Vec<Value> = Vec::new();
    for (index, series) in loaded.iter().enumerate() {
        match &series.status {
            SeriesStatus::SourceUnavailable(reason) => {
                warnings.push(format!("{}：{reason}", series.label));
                continue;
            }
            SeriesStatus::NoData => {
                warnings.push(format!("{}：所选时间窗内没有数据", series.label));
                continue;
            }
            SeriesStatus::Partial(reason) => {
                warnings.push(format!("{}：{reason}", series.label));
            }
            SeriesStatus::Ok => {}
        }
        let axis = requested
            .get(index)
            .map(|item| item.axis.as_str())
            .unwrap_or("LEFT");
        let slot = if axis == "RIGHT" { "RIGHT" } else { "LEFT" };
        if slot == "RIGHT" {
            if right_unit.is_none() {
                right_unit = Some(series.unit.clone());
            }
        } else if left_unit.is_none() {
            left_unit = Some(series.unit.clone());
        }
        placed.push(json!({
            "label": series.label,
            "unit": series.unit,
            "axis": slot,
            "points": series.points.iter().map(|(date, value)| json!({
                "date": date,
                "value": value,
            })).collect::<Vec<_>>(),
        }));
    }
    let x_labels = full_calendar(&dates);
    json!({
        "xLabels": x_labels,
        "series": placed,
        "leftUnit": left_unit,
        "rightUnit": right_unit,
        "warnings": warnings,
        "showLegend": show_legend,
    })
}

fn full_calendar(dates: &BTreeSet<String>) -> Vec<String> {
    let Some(first) = dates.iter().next() else {
        return Vec::new();
    };
    let Some(last) = dates.iter().next_back() else {
        return Vec::new();
    };
    let (Ok(start), Ok(end)) = (
        NaiveDate::parse_from_str(first, "%Y-%m-%d"),
        NaiveDate::parse_from_str(last, "%Y-%m-%d"),
    ) else {
        return dates.iter().cloned().collect();
    };
    let mut out = Vec::new();
    let mut cursor = start;
    while cursor <= end {
        out.push(cursor.to_string());
        cursor += Duration::days(1);
    }
    out
}

/// 面板总览：任务行、加权得分、本周柱状与指标卡读数。
pub fn overview(db: &Db, tab_id: &str) -> Result<Value, String> {
    let today = Local::now().date_naive();
    let today_text = today.to_string();
    let tasks = task_store::list_tasks(db)?;
    let records = today_records(db, &today_text);
    let streaks = task_store::streaks(db).unwrap_or_default();

    let mut rows = Vec::new();
    let mut weighted_score = 0.0;
    let mut total_weight = 0.0;
    let mut completed_count = 0i64;
    let mut active_count = 0i64;
    let mut best_streak = 0i64;
    for task in &tasks {
        let record = records.get(&task.id);
        let value = record.map(|row| row.0).unwrap_or(0.0);
        let completed = record.map(|row| row.1).unwrap_or(false);
        let score = record.map(|row| row.2).unwrap_or(0.0);
        let (current_streak, best) = streaks.get(&task.id).copied().unwrap_or((0, 0));
        if task.enabled {
            weighted_score += score;
            total_weight += task.weight;
            active_count += 1;
        }
        if completed {
            completed_count += 1;
        }
        best_streak = best_streak.max(current_streak);
        let progress = if task.threshold <= 0.0 {
            0.0
        } else {
            (value / task.threshold).clamp(0.0, 1.0)
        };
        rows.push(json!({
            "taskId": task.id,
            "title": task.title,
            "enabled": task.enabled,
            "completed": completed,
            "value": value,
            "threshold": task.threshold,
            "weight": task.weight,
            "unit": bucket_unit(&task.metric_bucket),
            "windowStartMinute": task.window_start_minute,
            "windowEndMinute": task.window_end_minute,
            "currentStreak": current_streak,
            "bestStreak": best,
            "progress": progress,
            "ruleSummary": "",
            "remindLevel": remind_level_name(task.remind_level),
        }));
    }

    Ok(json!({
        "date": today_text,
        "available": true,
        "weightedScore": weighted_score,
        "totalWeight": total_weight,
        "completedCount": completed_count,
        "activeCount": active_count,
        "bestCurrentStreak": best_streak,
        "weekScores": week_scores(db, today),
        "brokenSources": broken_sources(db),
        "rows": rows,
        "metrics": metric_readings(db, tab_id, today),
    }))
}

fn bucket_unit(bucket: &str) -> &'static str {
    match bucket {
        "DURATION_MINUTES" | "SLEEP_MINUTES" => "分钟",
        "STEPS" => "步",
        "COUNT" => "次",
        _ => "",
    }
}

fn bucket_label(bucket: &str) -> &'static str {
    match bucket {
        "DURATION_MINUTES" => "时长",
        "SLEEP_MINUTES" => "睡眠",
        "STEPS" => "步数",
        "COUNT" => "计数",
        "FLAG" => "完成情况",
        _ => "指标",
    }
}

fn remind_level_name(level: i64) -> &'static str {
    match level {
        1 => "弱提醒",
        2 => "强提醒",
        _ => "不提醒",
    }
}

/// `taskId → (value, completed, score)`
fn today_records(db: &Db, today: &str) -> HashMap<i64, (f64, bool, f64)> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare("SELECT taskId,value,completed,score FROM daily_record WHERE date = ?")
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([today], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, f64>(1)?,
                    row.get::<_, i64>(2)? != 0,
                    row.get::<_, f64>(3)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
    .unwrap_or_default()
    .into_iter()
    .map(|(task_id, value, completed, score)| (task_id, (value, completed, score)))
    .collect()
}

fn week_scores(db: &Db, today: NaiveDate) -> Vec<Value> {
    let start = today - Duration::days(today.weekday().num_days_from_monday() as i64);
    let records = task_store::records_in_range(db, &start.to_string(), &today.to_string())
        .unwrap_or_default();
    let mut by_date: BTreeMap<String, f64> = BTreeMap::new();
    for row in &records {
        *by_date.entry(row.date.clone()).or_insert(0.0) += row.score;
    }
    const LABELS: [&str; 7] = ["一", "二", "三", "四", "五", "六", "日"];
    let mut out = Vec::new();
    let mut cursor = start;
    while cursor <= today {
        let date = cursor.to_string();
        let label = LABELS[cursor.weekday().num_days_from_monday() as usize];
        out.push(json!({
            "date": date,
            "label": label,
            "value": by_date.get(&cursor.to_string()).copied().unwrap_or(0.0),
        }));
        cursor += Duration::days(1);
    }
    out
}

/// 指标卡读数：今天优先，缺失时回退到最近一条（与 QueryService 的 fallback 一致）。
fn metric_readings(db: &Db, tab_id: &str, today: NaiveDate) -> Value {
    let cards = match DashboardService::new(db).cards(tab_id) {
        Ok(cards) => cards,
        Err(_) => return json!({}),
    };
    let today_text = today.to_string();
    let mut out = Map::new();
    for card in cards.iter().filter(|card| card.card_type == "METRIC") {
        let Some(source) = card.source_key.clone() else {
            continue;
        };
        let bucket = card
            .metric_key
            .clone()
            .filter(|value| is_bucket(value))
            .or_else(|| bucket_of(db, &source));
        let Some(bucket) = bucket else {
            out.insert(
                card.card_id.clone(),
                json!({
                    "state": "SOURCE_UNAVAILABLE",
                    "title": "指标",
                    "valueText": "数据源已不存在",
                    "unit": "",
                    "date": Value::Null,
                    "fallback": false,
                }),
            );
            continue;
        };
        let display = metric_display_name(db, &source);
        let instance_id = card.instance_id.as_deref().unwrap_or("");
        let instance_label = instance_label(db, &source, instance_id);
        let display = if instance_label.is_empty() {
            display
        } else {
            format!("{display}·{instance_label}")
        };
        let title = format!("{} · {}", display, bucket_label(&bucket));
        let unit = bucket_unit(&bucket);
        match latest_metric(db, &source, &bucket, &today_text, instance_id) {
            Some((date, value)) => {
                let value_text = format_value(&bucket, value, unit);
                out.insert(
                    card.card_id.clone(),
                    json!({
                        "state": "VALUE",
                        "title": title,
                        "valueText": value_text,
                        "unit": unit,
                        "date": date.clone(),
                        "fallback": date != today_text,
                    }),
                );
            }
            None => {
                out.insert(
                    card.card_id.clone(),
                    json!({
                        "state": "NO_DATA",
                        "title": title,
                        "valueText": "还没有数据",
                        "unit": "",
                        "date": Value::Null,
                        "fallback": false,
                    }),
                );
            }
        }
    }
    Value::Object(out)
}

fn metric_display_name(db: &Db, source: &str) -> String {
    let from_meta: Option<String> = db
        .with_writer(|conn| {
            Ok(conn
                .query_row(
                    "SELECT displayName FROM metric_meta WHERE sourceType = ?",
                    [source],
                    |row| row.get::<_, String>(0),
                )
                .ok())
        })
        .unwrap_or(None);
    from_meta.filter(|value| !value.trim().is_empty()).unwrap_or_else(|| {
        source
            .strip_prefix("PLUGIN_")
            .unwrap_or(source)
            .to_string()
    })
}

/// 指标卡标题里的账号名；默认实例返回空串（保持老标题）。
///
/// 同一插件下若有两个账号起了同一个名字，追加 `#序号`（按创建顺序），
/// 否则两张卡标题完全一样，用户分不清是哪个账号。
fn instance_label(db: &Db, source: &str, instance_id: &str) -> String {
    if instance_id.is_empty() {
        return String::new();
    }
    let plugin_id = source
        .strip_prefix("PLUGIN_")
        .unwrap_or(source)
        .split(':')
        .next()
        .unwrap_or("")
        .to_string();
    if plugin_id.is_empty() {
        return String::new();
    }
    db.with_writer(|conn| {
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT label, createdAt FROM plugin_instance \
                 WHERE pluginId = ? AND instanceId = ?",
                rusqlite::params![plugin_id, instance_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .ok();
        let Some((label, created_at)) = row else {
            return Ok(String::new());
        };
        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM plugin_instance \
                 WHERE pluginId = ? AND label = ? AND deletedAt IS NULL",
                rusqlite::params![plugin_id, label],
                |row| row.get(0),
            )
            .unwrap_or(1);
        if total <= 1 {
            return Ok(label);
        }
        // 同创建时间时用 instanceId 兜底排序，保证序号稳定
        let index: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM plugin_instance \
                 WHERE pluginId = ? AND label = ? AND deletedAt IS NULL \
                   AND ((createdAt < ?) OR (createdAt = ? AND instanceId <= ?))",
                rusqlite::params![plugin_id, label, created_at, created_at, instance_id],
                |row| row.get(0),
            )
            .unwrap_or(1);
        Ok(format!("{label} #{index}"))
    })
    .unwrap_or_default()
}

/// 断源聚合（M9）：把 `source_health` 里 `healthy = 0` 的行转成面板卡片要的形状。
///
/// 只列插件源（`PLUGIN_<pluginId>:<metricKey>`）：内置源（屏幕使用、手动打卡）在桌面端
/// 没有采集器，检查结果由 Kotlin 侧的 `SourceHealthChecker` 产生，不会写进这个库；
/// 在这里凭空补一行只会让用户去找一个不存在的授权开关。
///
/// 同一插件多个指标各自失败时按指标各列一行，与 Android 侧口径一致。
/// 健康为 1 的行不列——「一切正常」由前端的空态表达，不占用列表。
fn broken_sources(db: &Db) -> Value {
    let rows: Vec<(String, String)> = db
        .with_writer(|conn| -> Result<Vec<(String, String)>, String> {
            let mut stmt = conn
                .prepare(
                    "SELECT sourceType,message FROM source_health WHERE healthy = 0 \
                     ORDER BY sourceType",
                )
                .map_err(|error| error.to_string())?;
            let mut cursor = stmt.query([]).map_err(|error| error.to_string())?;
            let mut out = Vec::new();
            while let Some(row) = cursor.next().map_err(|error| error.to_string())? {
                out.push((
                    row.get::<_, String>(0).map_err(|error| error.to_string())?,
                    row.get::<_, String>(1).map_err(|error| error.to_string())?,
                ));
            }
            Ok(out)
        })
        .unwrap_or_default();

    Value::Array(
        rows.into_iter()
            .filter_map(|(source, message)| {
                let rest = source.strip_prefix("PLUGIN_")?;
                let (plugin_id, metric_key) = rest.split_once(':')?;
                Some(json!({
                    "displayName": plugin_source_label(db, source.as_str(), plugin_id, metric_key),
                    // 具体原因（登录过期 / 接口变了 / 契约不匹配）由插件自己给，宿主不猜
                    "message": if message.trim().is_empty() {
                        "最近一次采集失败，插件未给出原因".to_string()
                    } else {
                        message
                    },
                    // 桌面端没有可跳转的授权页，state 只有一种：采集失败
                    "state": "DEGRADED",
                    "actionKey": Value::Null,
                }))
            })
            .collect(),
    )
}

/// 断源条目的展示名：`插件短名·指标名`（如 `mihealth·步数`）。
///
/// 桌面核心库里没有插件清单的 `displayName`（它只在壳的注册表里），
/// 所以用 pluginId 的最后一段代替；指标名优先取 `metric_meta.displayName`。
fn plugin_source_label(db: &Db, source: &str, plugin_id: &str, metric_key: &str) -> String {
    let metric = metric_display_name(db, source);
    let metric = metric.strip_prefix("PLUGIN_").unwrap_or(metric.as_str());
    // 兜底路径下拿到的是整条 sourceType（`pluginId:metricKey`），只留指标名
    let metric = metric.rsplit(':').next().unwrap_or(metric);
    let metric = if metric.trim().is_empty() { metric_key } else { metric };
    let short = plugin_id.rsplit('.').next().unwrap_or(plugin_id);
    format!("{short}·{metric}")
}

fn latest_metric(
    db: &Db,
    source: &str,
    bucket: &str,
    today: &str,
    instance_id: &str,
) -> Option<(String, f64)> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT date,value FROM metric \
                 WHERE sourceType = ? AND instanceId = ? AND bucket = ? AND date <= ? \
                 ORDER BY date DESC LIMIT 1",
            )
            .map_err(|error| error.to_string())?;
        let mut rows = stmt
            .query(rusqlite::params![source, instance_id, bucket, today])
            .map_err(|error| error.to_string())?;
        match rows.next().map_err(|error| error.to_string())? {
            Some(row) => Ok(Some((
                row.get::<_, String>(0).map_err(|error| error.to_string())?,
                row.get::<_, f64>(1).map_err(|error| error.to_string())?,
            ))),
            None => Ok(None),
        }
    })
    .unwrap_or(None)
}

fn format_value(bucket: &str, value: f64, unit: &str) -> String {
    match bucket {
        "FLAG" => {
            if value > 0.0 {
                "完成".to_string()
            } else {
                "未完成".to_string()
            }
        }
        "SLEEP_MINUTES" => format!("{:.1} 小时", value / 60.0),
        _ => {
            let number = if (value - value.trunc()).abs() < f64::EPSILON {
                format!("{}", value.trunc() as i64)
            } else {
                format!("{:.1}", value)
            };
            if unit.is_empty() {
                number
            } else {
                format!("{number} {unit}")
            }
        }
    }
}
pub fn sources(db: &Db) -> Result<Value, String> {
    let mut items: Vec<Value> = Vec::new();
    let rows = db
        .with_writer(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT m.sourceType, m.bucket, COALESCE(meta.displayName, ''), \
                     COALESCE(meta.unit, ''), COALESCE(meta.pluginId, '') \
                     FROM metric m LEFT JOIN metric_meta meta ON meta.sourceType = m.sourceType \
                     GROUP BY m.sourceType, m.bucket",
                )
                .map_err(|error| error.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                    ))
                })
                .map_err(|error| error.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())
        })
        .unwrap_or_default();
    for (source, bucket, display, unit, plugin_id) in rows {
        let group = if plugin_id.is_empty() {
            "原生"
        } else {
            "插件"
        };
        items.push(json!({
            "sourceKey": source,
            "displayName": if display.is_empty() { group.to_string() } else { display.clone() },
            "metricKey": bucket,
            "label": if display.is_empty() { source.clone() } else { display },
            "unit": unit,
            "taskId": Value::Null,
        }));
    }
    let builtin = [
        ("BUILTIN_DAILY_SCORE", "每日得分", "分", false),
        ("BUILTIN_COMPLETION_RATE", "每日完成率", "%", false),
        ("BUILTIN_DONE_TASK_COUNT", "完成待办数", "条", false),
        ("BUILTIN_STREAK", "连击天数走势", "天", true),
        ("BUILTIN_RULE_COMPLETION", "单条规则完成率", "%", true),
        ("BUILTIN_MANUAL_MARK_COUNT", "手动打卡次数", "次", false),
    ];
    let tasks = task_store::list_tasks(db).unwrap_or_default();
    for (key, label, unit, needs_task) in builtin {
        if needs_task {
            for task in &tasks {
                items.push(json!({
                    "sourceKey": "BUILTIN",
                    "displayName": "内置",
                    "metricKey": key,
                    "label": format!("{label} · {}", task.title),
                    "unit": unit,
                    "taskId": task.id,
                }));
            }
        } else {
            items.push(json!({
                "sourceKey": "BUILTIN",
                "displayName": "内置",
                "metricKey": key,
                "label": label,
                "unit": unit,
                "taskId": Value::Null,
            }));
        }
    }
    Ok(Value::Array(items))
}

/// 指标卡数据源候选：按源聚合，每个桶一项。
pub fn metric_sources(db: &Db) -> Result<Value, String> {
    let rows = db
        .with_writer(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT m.sourceType, m.instanceId, m.bucket, COALESCE(meta.displayName, ''), \
                     COALESCE(meta.unit, ''), COALESCE(meta.pluginId, ''), \
                     COALESCE(pi.label, '') \
                     FROM metric m LEFT JOIN metric_meta meta ON meta.sourceType = m.sourceType \
                     LEFT JOIN plugin_instance pi ON pi.pluginId = meta.pluginId \
                       AND pi.instanceId = m.instanceId \
                     GROUP BY m.sourceType, m.instanceId, m.bucket",
                )
                .map_err(|error| error.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, String>(6)?,
                    ))
                })
                .map_err(|error| error.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())
        })
        .unwrap_or_default();
    let mut grouped: BTreeMap<String, (String, Vec<Value>)> = BTreeMap::new();
    for (source, instance_id, bucket, display, unit, plugin_id, instance_label) in rows {
        let group = if plugin_id.is_empty() { "原生" } else { "插件" };
        let group_key = if instance_id.is_empty() {
            source.clone()
        } else {
            format!("{source}#{instance_id}")
        };
        let mut group_name = if display.is_empty() {
            group.to_string()
        } else {
            display.clone()
        };
        if !instance_label.is_empty() {
            group_name = format!("{group_name}·{instance_label}");
        }
        let entry = grouped
            .entry(group_key)
            .or_insert_with(|| (group_name, Vec::new()));
        entry.1.push(json!({
            "sourceKey": source,
            "instanceId": instance_id,
            "instanceLabel": instance_label,
            "metricKey": bucket,
            "label": if display.is_empty() { bucket.clone() } else { display },
            "unit": unit,
        }));
    }
    let items = grouped
        .into_iter()
        .map(|(_, (group, metrics))| {
            let first = metrics.first().cloned().unwrap_or(Value::Null);
            json!({
                "sourceKey": first.get("sourceKey").cloned().unwrap_or(Value::Null),
                "instanceId": first.get("instanceId").cloned().unwrap_or(Value::Null),
                "displayName": group,
                "groupName": group,
                "metrics": metrics,
            })
        })
        .collect();
    Ok(Value::Array(items))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let dir = std::env::temp_dir().join(format!(
            "lb-chart-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Db::open(dir.join("lifeboard.db")).expect("打开测试库失败")
    }

    #[test]
    fn 折线卡读出真实日期并铺满日历() {
        let db = fixture();
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO metric(sourceType,date,bucket,value,updatedAt) VALUES('SCREEN_TIME','2026-11-30','DURATION_MINUTES',120,0)",
                [],
            )
            .map_err(|error| error.to_string())?;
            conn.execute(
                "INSERT INTO metric(sourceType,date,bucket,value,updatedAt) VALUES('SCREEN_TIME','2026-12-01','DURATION_MINUTES',60,0)",
                [],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
        let config = r#"{"v":3,"type":"LINE","timeWindow":7,"showLegend":true,
            "series":[{"source":"SCREEN_TIME","metric":"DURATION_MINUTES","label":"屏幕时长","unit":"分钟","axis":"LEFT"}]}"#;
        let value = read_card(&db, "card_1", Some(config), NaiveDate::from_ymd_opt(2026, 12, 1).unwrap());
        assert_eq!(value["state"], "OK");
        let points = value["model"]["series"][0]["points"].as_array().unwrap();
        assert_eq!(points.len(), 2);
        let labels = value["model"]["xLabels"].as_array().unwrap();
        assert_eq!(labels.len(), 2, "11-30 到 12-01 应铺两天");
    }

    #[test]
    fn 内置得分按记录求和且缺失日不出点() {
        let db = fixture();
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO task(id,title,sourceType,metricBucket,threshold,weight,remindLevel,\
                 windowStartMinute,windowEndMinute,enabled,windows,startDate,endDate,repeatType,\
                 weekdayMask,anchorDay,anchorMonth,ruleId,timeSource,doneRemindLevel,\
                 doneToastEnabled,windowOffsetMinutes,updatedAt) VALUES(1,'任务','MANUAL','COUNT',1,2,0,0,0,1,'',\
                 '2026-01-01','2026-12-31','DAILY','',1,1,0,'FOLLOW_RULE',0,0,0,0)",
                [],
            )
            .map_err(|error| error.to_string())?;
            conn.execute(
                "INSERT INTO daily_record(taskId,date,value,completed,score,origin,updatedAt) \
                 VALUES(1,'2026-11-30',1,1,2.0,'MANUAL',0)",
                [],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
        let config = r#"{"v":3,"type":"LINE","timeWindow":7,"series":[
            {"source":"BUILTIN","metric":"BUILTIN_DAILY_SCORE","label":"每日得分","unit":"分","axis":"LEFT"}]}"#;
        let value = read_card(&db, "card_2", Some(config), NaiveDate::from_ymd_opt(2026, 12, 1).unwrap());
        assert_eq!(value["state"], "OK");
        assert_eq!(value["model"]["series"][0]["points"][0]["value"], 2.0);
    }

    #[test]
    fn 坏配置返回_CONFIG_ERROR() {
        let db = fixture();
        let value = read_card(&db, "card_3", Some("{\"v\":9,\"type\":\"LINE\"}"), NaiveDate::from_ymd_opt(2026, 12, 1).unwrap());
        assert_eq!(value["state"], "CONFIG_ERROR");
        assert_eq!(value["configError"], true);
    }

    #[test]
    fn 断源只列健康为0的插件源() {
        let db = fixture();
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO metric_meta(sourceType,pluginId,metricKey,displayName,unit,bucket,updatedAt) \
                 VALUES('PLUGIN_com.lifeboard.plugin.mihealth:steps','com.lifeboard.plugin.mihealth',\
                 'steps','步数','步','STEPS',0)",
                [],
            )
            .map_err(|error| error.to_string())?;
            // healthy=0：登录过期，应当出现在列表里
            conn.execute(
                "INSERT INTO source_health(sourceType,healthy,lastSuccessAt,message) \
                 VALUES('PLUGIN_com.lifeboard.plugin.mihealth:steps',0,0,'登录状态已失效，请重新登录')",
                [],
            )
            .map_err(|error| error.to_string())?;
            // healthy=1：正常，不该出现
            conn.execute(
                "INSERT INTO source_health(sourceType,healthy,lastSuccessAt,message) \
                 VALUES('PLUGIN_com.lifeboard.demo.web:visits',1,0,'')",
                [],
            )
            .map_err(|error| error.to_string())?;
            // 内置源即便失败也不列：桌面端没有采集器，补一行会误导用户去找授权开关
            conn.execute(
                "INSERT INTO source_health(sourceType,healthy,lastSuccessAt,message) \
                 VALUES('SCREEN_TIME',0,0,'未授予使用情况访问权限')",
                [],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();

        let value = broken_sources(&db);
        let entries = value.as_array().unwrap();
        assert_eq!(entries.len(), 1, "只有 healthy=0 的插件源应被列出");
        assert_eq!(entries[0]["displayName"], "mihealth·步数");
        assert_eq!(entries[0]["state"], "DEGRADED");
        assert_eq!(entries[0]["message"], "登录状态已失效，请重新登录");
        assert_eq!(entries[0]["actionKey"], Value::Null);
    }

    #[test]
    fn 断源无记录与空原因都能给出可读结果() {
        let db = fixture();
        assert_eq!(broken_sources(&db).as_array().unwrap().len(), 0, "无记录应为空数组");

        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO source_health(sourceType,healthy,lastSuccessAt,message) \
                 VALUES('PLUGIN_com.lifeboard.plugin.dsh:conversations',0,0,'')",
                [],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();

        let value = broken_sources(&db);
        let entry = &value.as_array().unwrap()[0];
        // 没有 metric_meta 时退回指标键，仍能认出是哪个源
        assert_eq!(entry["displayName"], "dsh·conversations");
        assert!(
            entry["message"].as_str().unwrap().contains("未给出原因"),
            "空原因要换成可读文案，而不是留空白"
        );
    }
}
