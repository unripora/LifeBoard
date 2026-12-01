//! 规则页与规则编辑域（Phase 5.5）。
//!
//! 对应 Kotlin `RulesService`：列表分组、条件摘要、编辑初值、保存校验
//! 与自建源创建逐项对齐。今日计数、授权状态、通知联动依赖平台后端，
//! Rust Core 尚无实现，按 Kotlin「未装配」分支降级（0 / null / false / 空列表）。

use crate::db::Db;
use crate::services::rule_dto::{
    blank_edit, condition_summary, opt_bool, opt_i64, opt_string, request_weekdays,
    request_windows, source_option, CaptureRuleSchedule,
};
use crate::services::rule_store::{self, CaptureRule};
use crate::services::schedule::{self, RepeatType};
use crate::services::source::{self, CustomSource, MetricBucket};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// 规则读写入口。
pub struct RuleService<'a> {
    db: &'a Db,
}

impl<'a> RuleService<'a> {
    pub fn new(db: &'a Db) -> Self {
        Self { db }
    }

    /// `rules.page`。
    pub fn page(&self) -> Result<Value, String> {
        let rules = rule_store::all_rules(self.db)?;
        let sources = source::custom_sources(self.db)?;
        let by_key: BTreeMap<String, &CustomSource> =
            sources.iter().map(|item| (item.key(), item)).collect();

        let mut groups: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for rule in &rules {
            let schedule = CaptureRuleSchedule::of(rule);
            let display_name = by_key
                .get(&rule.source_name)
                .map(|item| item.display_name.clone())
                .unwrap_or_else(|| rule.source_name.clone());
            groups.entry(rule.package_name.clone()).or_default().push(json!({
                "id": rule.id,
                "sourceKey": rule.source_name,
                "sourceName": display_name,
                "bucket": rule.bucket_name,
                "conditionSummary": condition_summary(rule),
                "scheduleSummary": schedule.summary(),
                "todayCount": Value::Null,
                "enabled": rule.enabled,
            }));
        }
        let groups: Vec<Value> = groups
            .into_iter()
            .map(|(package_name, rules)| {
                json!({
                    "packageName": package_name,
                    "appLabel": package_name,
                    "todayTotal": 0.0,
                    "rules": rules,
                })
            })
            .collect();

        Ok(json!({
            "listenerEnabled": false,
            "captureEnabled": false,
            "ruleCount": rules.len(),
            "enabledCount": rules.iter().filter(|rule| rule.enabled).count(),
            "sources": sources.iter().map(source_option).collect::<Vec<_>>(),
            "groups": groups,
        }))
    }

    /// `rules.apps`：无应用目录实现，返回空列表。
    pub fn apps(&self) -> Value {
        json!([])
    }

    /// `rules.permissions.refresh`：两项授权状态在桌面端恒为 false。
    pub fn permissions(&self) -> Value {
        json!({
            "listenerEnabled": false,
            "captureEnabled": false,
            "channelReady": false,
        })
    }

    /// `rules.clearToday`：没有今日计数后端，按 Kotlin 降级返回 false。
    pub fn clear_today(&self) -> bool {
        false
    }

    /// `rules.toggle`。
    pub fn set_enabled(&self, id: i64, enabled: bool) -> Result<bool, String> {
        let Some(mut rule) = rule_store::load_rule(self.db, id)? else {
            return Ok(false);
        };
        if rule.enabled == enabled {
            return Ok(true);
        }
        rule.enabled = enabled;
        Ok(rule_store::save_rule(self.db, &rule).is_ok())
    }

    /// `rules.delete`：与 Kotlin 一致，不存在也返回 true。
    pub fn delete(&self, id: i64) -> Result<bool, String> {
        Ok(rule_store::delete_rule(self.db, id).is_ok())
    }

    /// `rules.edit`。
    pub fn edit(&self, rule_id: i64, package_name: &str) -> Result<Value, String> {
        let sources = source::custom_sources(self.db)?;
        let base = blank_edit(package_name, &sources);
        if rule_id == 0 {
            return Ok(base);
        }
        let Some(rule) = rule_store::load_rule(self.db, rule_id)? else {
            let mut draft = base;
            draft["warning"] = json!("规则不存在，可能已被删除");
            return Ok(draft);
        };
        let schedule = CaptureRuleSchedule::of(&rule);
        let weekdays: Vec<i64> = schedule.weekdays().iter().copied().collect();
        let windows: Vec<Value> = schedule
            .windows()
            .iter()
            .map(|window| {
                json!({ "startMinute": window.start_minute, "endMinute": window.end_minute })
            })
            .collect();
        let resolved = sources.iter().any(|item| item.key() == rule.source_name);
        let warning = if resolved {
            Value::Null
        } else {
            json!(format!(
                "数据源「{}」已不可用，请重新选择",
                rule.source_name
            ))
        };
        Ok(json!({
            "id": rule.id,
            "packageName": rule.package_name,
            "appLabel": rule.package_name,
            "sourceKey": rule.source_name,
            "bucket": rule.bucket_name,
            "includeKeywords": rule.include_keywords,
            "excludeKeywords": rule.exclude_keywords,
            "timeRegex": rule.time_regex,
            "windows": windows,
            "startDate": rule.start_date,
            "endDate": rule.end_date,
            "repeatType": RepeatType::from_name(&rule.repeat_type).name(),
            "weekdays": weekdays,
            "anchorDay": rule.anchor_day,
            "anchorMonth": rule.anchor_month,
            "dailyOnce": rule.daily_once,
            "enabled": rule.enabled,
            "sources": sources.iter().map(source_option).collect::<Vec<_>>(),
            "apps": [],
            "warning": warning,
        }))
    }

    /// `rules.save`。
    pub fn save(&self, request: &Value) -> Result<Value, String> {
        let package_name = opt_string(request, "packageName", "");
        if package_name.trim().is_empty() {
            return Ok(json!({ "ok": false, "ruleId": null, "message": "先选择要应用" }));
        }
        let source_key = opt_string(request, "sourceKey", "");
        if source_key.trim().is_empty() {
            return Ok(json!({ "ok": false, "ruleId": null, "message": "先选择数据源" }));
        }
        let windows = match request_windows(request) {
            Ok(windows) => windows,
            Err(error) => {
                return Ok(json!({
                    "ok": false,
                    "ruleId": null,
                    "message": format!("保存失败：{error}"),
                }))
            }
        };
        if windows.is_empty() {
            return Ok(json!({
                "ok": false,
                "ruleId": null,
                "message": "至少保留一个生效时段",
            }));
        }
        let start_date = opt_string(request, "startDate", "");
        let end_date = opt_string(request, "endDate", "");
        if !start_date.is_empty() && !end_date.is_empty() && start_date > end_date {
            return Ok(json!({
                "ok": false,
                "ruleId": null,
                "message": "开始日期不能晚于结束日期",
            }));
        }
        let weekdays = request_weekdays(request);
        let repeat_type = opt_string(request, "repeatType", "DAILY");
        if repeat_type == RepeatType::Weekly.name() && weekdays.is_empty() {
            return Ok(json!({
                "ok": false,
                "ruleId": null,
                "message": "每周规则需要选择具体星期",
            }));
        }

        let first = windows[0];
        let rule = CaptureRule {
            id: opt_i64(request, "id", 0),
            package_name,
            source_name: source_key,
            bucket_name: opt_string(request, "bucket", "FLAG"),
            include_keywords: opt_string(request, "includeKeywords", ""),
            exclude_keywords: opt_string(request, "excludeKeywords", ""),
            time_regex: opt_string(request, "timeRegex", ""),
            window_start_minute: first.start_minute,
            window_end_minute: first.end_minute,
            daily_once: opt_bool(request, "dailyOnce", true),
            enabled: opt_bool(request, "enabled", true),
            // Kotlin 的保存入参不带 createdAt，落库即 0；这里照抄，不擅自改成当前时间
            created_at: 0,
            windows: schedule::encode_windows(&windows),
            start_date,
            end_date,
            repeat_type: RepeatType::from_name(&repeat_type).name().to_string(),
            weekday_mask: schedule::encode_weekdays(&weekdays),
            anchor_day: opt_i64(request, "anchorDay", 1),
            anchor_month: opt_i64(request, "anchorMonth", 1),
        };
        match rule_store::save_rule(self.db, &rule) {
            Ok(rule_id) => Ok(json!({
                "ok": true,
                "ruleId": rule_id,
                "message": "规则已保存",
            })),
            Err(error) => Ok(json!({
                "ok": false,
                "ruleId": null,
                "message": format!("保存失败：{error}"),
            })),
        }
    }

    /// `rules.source.create`。
    pub fn create_source(&self, name: &str, bucket: &str) -> Result<Value, String> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Ok(json!({ "ok": false, "message": "数据源名称不能为空" }));
        }
        let bucket = MetricBucket::from_name(bucket).unwrap_or(MetricBucket::Count);
        let source = CustomSource {
            id: 0,
            display_name: trimmed.to_string(),
            bucket,
        };
        match rule_store::insert_custom_source(self.db, &source, 0) {
            Ok(_) => Ok(json!({
                "ok": true,
                "message": format!("已新建数据源「{trimmed}」"),
            })),
            Err(error) => Ok(json!({
                "ok": false,
                "message": format!("新建失败：{error}"),
            })),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-rule-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Db::open(&path).expect("打开临时库失败")
    }

    fn insert_rule(db: &Db, package: &str, enabled: bool, include: &str) {
        let rule = CaptureRule {
            id: 0,
            package_name: package.to_string(),
            source_name: "CUSTOM_1".to_string(),
            bucket_name: "COUNT".to_string(),
            include_keywords: include.to_string(),
            exclude_keywords: "广告".to_string(),
            time_regex: String::new(),
            window_start_minute: 0,
            window_end_minute: 1440,
            daily_once: true,
            enabled,
            created_at: 0,
            windows: "540-570".to_string(),
            start_date: String::new(),
            end_date: String::new(),
            repeat_type: "DAILY".to_string(),
            weekday_mask: String::new(),
            anchor_day: 1,
            anchor_month: 1,
        };
        rule_store::save_rule(db, &rule).unwrap();
    }

    fn create_custom(db: &Db) {
        rule_store::insert_custom_source(
            db,
            &CustomSource {
                id: 0,
                display_name: "喝水".to_string(),
                bucket: MetricBucket::Count,
            },
            0,
        )
        .unwrap();
    }

    #[test]
    fn 规则页分组排序与摘要() {
        let db = fixture();
        create_custom(&db);
        insert_rule(&db, "com.b", true, "打卡,签到");
        insert_rule(&db, "com.a", true, "");
        insert_rule(&db, "com.a", false, "x");

        let page = RuleService::new(&db).page().unwrap();
        assert_eq!(page["ruleCount"], 3);
        assert_eq!(page["enabledCount"], 2);
        assert_eq!(page["listenerEnabled"], false);
        assert_eq!(page["sources"][0]["key"], "CUSTOM_1");
        assert_eq!(page["sources"][0]["unit"], "次");

        let groups = page["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["packageName"], "com.a");
        assert_eq!(groups[0]["rules"].as_array().unwrap().len(), 2);
        assert_eq!(groups[0]["rules"][0]["todayCount"], Value::Null);
        assert_eq!(groups[0]["rules"][0]["conditionSummary"], "排除 广告");
        assert_eq!(groups[0]["rules"][0]["scheduleSummary"], "每日 · 09:00–09:30");
        assert_eq!(groups[0]["rules"][0]["sourceName"], "喝水");
        assert_eq!(groups[1]["rules"][0]["conditionSummary"], "含 打卡、签到 · 排除 广告");
    }

    #[test]
    fn 编辑页默认值与不存在警告() {
        let db = fixture();
        create_custom(&db);
        let service = RuleService::new(&db);

        let draft = service.edit(0, "com.demo").unwrap();
        assert_eq!(draft["packageName"], "com.demo");
        assert_eq!(draft["bucket"], "FLAG");
        assert_eq!(draft["windows"][0]["endMinute"], 1440);
        assert_eq!(draft["sources"].as_array().unwrap().len(), 1);
        assert_eq!(draft["warning"], Value::Null);

        let missing = service.edit(99, "").unwrap();
        assert_eq!(missing["warning"], "规则不存在，可能已被删除");
    }

    #[test]
    fn 编辑页回填规则并在源不可用时警告() {
        let db = fixture();
        insert_rule(&db, "com.demo", true, "打卡");
        let draft = RuleService::new(&db).edit(1, "").unwrap();
        assert_eq!(draft["id"], 1);
        assert_eq!(draft["includeKeywords"], "打卡");
        assert_eq!(draft["windows"][0]["startMinute"], 540);
        assert_eq!(
            draft["warning"],
            "数据源「CUSTOM_1」已不可用，请重新选择"
        );
    }

    #[test]
    fn 保存校验与成功落库() {
        let db = fixture();
        let service = RuleService::new(&db);

        let empty_package = json!({ "packageName": " ", "sourceKey": "CUSTOM_1" });
        assert_eq!(service.save(&empty_package).unwrap()["message"], "先选择要应用");

        let empty_source = json!({ "packageName": "com.demo", "sourceKey": "" });
        assert_eq!(service.save(&empty_source).unwrap()["message"], "先选择数据源");

        let no_window = json!({
            "packageName": "com.demo",
            "sourceKey": "CUSTOM_1",
            "windows": [],
        });
        assert_eq!(service.save(&no_window).unwrap()["message"], "至少保留一个生效时段");

        let bad_date = json!({
            "packageName": "com.demo",
            "sourceKey": "CUSTOM_1",
            "windows": [{ "startMinute": 0, "endMinute": 1440 }],
            "startDate": "2026-12-02",
            "endDate": "2026-12-01",
        });
        assert_eq!(service.save(&bad_date).unwrap()["message"], "开始日期不能晚于结束日期");

        let weekly_empty = json!({
            "packageName": "com.demo",
            "sourceKey": "CUSTOM_1",
            "windows": [{ "startMinute": 0, "endMinute": 1440 }],
            "repeatType": "WEEKLY",
        });
        assert_eq!(service.save(&weekly_empty).unwrap()["message"], "每周规则需要选择具体星期");

        let valid = json!({
            "packageName": "com.demo",
            "sourceKey": "CUSTOM_1",
            "windows": [{ "startMinute": 540, "endMinute": 570 }],
            "repeatType": "WEEKLY",
            "weekdays": [1, 3, 5],
        });
        let saved = service.save(&valid).unwrap();
        assert_eq!(saved["ok"], true);
        assert_eq!(saved["message"], "规则已保存");
        let rule_id = saved["ruleId"].as_i64().unwrap();
        let rule = rule_store::load_rule(&db, rule_id).unwrap().unwrap();
        assert_eq!(rule.windows, "540-570");
        assert_eq!(rule.weekday_mask, "1,3,5");
        assert_eq!(rule.created_at, 0);
    }

    #[test]
    fn 开关删除与自建源创建() {
        let db = fixture();
        create_custom(&db);
        insert_rule(&db, "com.demo", true, "");
        let service = RuleService::new(&db);

        assert!(service.set_enabled(1, false).unwrap());
        assert!(!rule_store::load_rule(&db, 1).unwrap().unwrap().enabled);
        assert!(service.set_enabled(1, false).unwrap());
        assert!(!service.set_enabled(99, true).unwrap());
        assert!(service.delete(1).unwrap());
        assert!(service.delete(1).unwrap());

        assert_eq!(service.create_source("  ", "COUNT").unwrap()["message"], "数据源名称不能为空");
        let created = service.create_source(" 阅读 ", "UNKNOWN").unwrap();
        assert_eq!(created["ok"], true);
        let sources = source::custom_sources(&db).unwrap();
        assert_eq!(sources.len(), 2);
        assert_eq!(sources[1].display_name, "阅读");
        assert_eq!(sources[1].bucket, MetricBucket::Count);
        assert_eq!(service.clear_today(), false);
        assert_eq!(service.apps(), json!([]));
        assert_eq!(service.permissions()["channelReady"], false);
    }
}
