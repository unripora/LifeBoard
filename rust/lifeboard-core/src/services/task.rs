//! 面板任务域（Phase 5.5）。
//!
//! 对应 Kotlin `TaskEditService` 与 `ApplicationServices.task*`：
//! 校验文案、默认值、数据源解析、打卡与重新判定的口径都照同一份实现，
//! 桥层只做参数解码与结果编码。
//!
//! 插件指标注册表与规则后端尚未装配：`panel.rule.list` 只按包名分组、
//! 应用名退回包名，与 Kotlin 桌面端空实现一致。

use crate::db::Db;
use crate::services::schedule::{self, RepeatType, ScheduleRule, TimeWindow};
use crate::services::source;
use crate::services::task_dto::{
    bucket_json, default_task_dto, draft_remind_code, draft_time_source, task_from_dto, task_to_dto,
};
use crate::services::task_store::{self, TaskRecord};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const GROUP_BUILTIN: &str = "原生";
const GROUP_CUSTOM: &str = "自建";

fn today() -> String {
    chrono::Local::now().date_naive().to_string()
}

/// 面板任务读写入口。
pub struct TaskService<'a> {
    db: &'a Db,
}

impl<'a> TaskService<'a> {
    pub fn new(db: &'a Db) -> Self {
        Self { db }
    }

    /// `panel.task.get`：`taskId = 0` 返回默认草稿；不存在返回 `None`。
    pub fn get(&self, task_id: i64) -> Result<Option<Value>, String> {
        if task_id == 0 {
            return Ok(Some(default_task_dto()));
        }
        let record = task_store::load_task(self.db, task_id)?;
        Ok(record.map(|task| task_to_dto(&task)))
    }

    /// `panel.task.save`：校验失败返回可直接展示的文案。
    pub fn save(&self, task: &Value) -> Result<i64, String> {
        let draft = task_from_dto(task)?;
        if draft.title.trim().is_empty() {
            return Err("任务名称不能为空".to_string());
        }
        if !(draft.threshold > 0.0) {
            return Err("阈值需为大于 0 的数字".to_string());
        }
        if !(draft.weight > 0.0) {
            return Err("权重需为大于 0 的数字".to_string());
        }
        let windows = if draft.windows.is_empty() {
            vec![TimeWindow::WHOLE_DAY]
        } else {
            draft.windows.clone()
        };
        let first = windows[0];
        if first.start_minute >= first.end_minute {
            return Err("检测时段结束必须晚于开始".to_string());
        }

        let source = source::resolve_source(self.db, &draft.source_key)?;
        let bucket = source::resolve_bucket(&source, &draft.bucket);
        let record = TaskRecord {
            id: draft.id,
            title: draft.title.trim().to_string(),
            source_type: source.key,
            metric_bucket: bucket.name().to_string(),
            threshold: draft.threshold,
            weight: draft.weight,
            remind_level: draft_remind_code(&draft.remind_level, 1),
            window_start_minute: first.start_minute,
            window_end_minute: first.end_minute,
            enabled: draft.enabled,
            windows: schedule::encode_windows(&windows),
            start_date: draft.start_date,
            end_date: draft.end_date,
            repeat_type: RepeatType::from_name(&draft.repeat_type)
                .name()
                .to_string(),
            weekday_mask: schedule::encode_weekdays(&draft.weekdays),
            anchor_day: draft.anchor_day.clamp(1, 31),
            anchor_month: draft.anchor_month.clamp(1, 12),
            rule_id: draft.rule_id,
            time_source: draft_time_source(&draft.time_source).to_string(),
            done_remind_level: draft_remind_code(&draft.done_remind_level, 0),
            done_toast_enabled: draft.done_toast_enabled,
            window_offset_minutes: draft.window_offset_minutes.clamp(-60, 60),
        };
        task_store::save_task(self.db, &record).map_err(|error| format!("保存失败：{error}"))
    }

    /// `panel.task.delete`：任务不存在或删除失败返回 `false`。
    pub fn delete(&self, task_id: i64) -> Result<bool, String> {
        if task_store::load_task(self.db, task_id)?.is_none() {
            return Ok(false);
        }
        Ok(task_store::delete_task(self.db, task_id).is_ok())
    }

    /// `panel.task.enabled`。
    pub fn set_enabled(&self, task_id: i64, enabled: bool) -> Result<bool, String> {
        task_store::set_enabled(self.db, task_id, enabled)
    }

    /// `panel.task.markDone`：当日已有采集值时拒绝人工覆盖。
    pub fn mark_done(&self, task_id: i64) -> Result<Value, String> {
        let Some(task) = task_store::load_task(self.db, task_id)? else {
            return Ok(json!({ "ok": false, "message": "任务不存在" }));
        };
        let date = today();
        match task_store::metric_value(self.db, &task.source_type, &date, &task.metric_bucket) {
            Ok(Some(value)) if value > 0.0 => {
                return Ok(json!({ "ok": false, "message": "今天已经采集到数据，不能手动完成" }))
            }
            Ok(_) => {}
            Err(error) => {
                return Ok(json!({ "ok": false, "message": format!("打卡失败：{error}") }))
            }
        }
        let written = task_store::save_record(
            self.db,
            task.id,
            &date,
            task.threshold,
            true,
            task.weight,
            "MANUAL",
        )
        .and_then(|_| task_store::refresh_streak(self.db, task.id, &date, true));
        Ok(match written {
            Ok(()) => json!({ "ok": true, "message": null }),
            Err(error) => json!({ "ok": false, "message": format!("打卡失败：{error}") }),
        })
    }

    /// `panel.task.reevaluate`：重新判定当日全部启用任务，返回任务数。
    pub fn reevaluate(&self) -> Result<usize, String> {
        let tasks = task_store::list_enabled_tasks(self.db)?;
        let date = today();
        for task in &tasks {
            let value =
                task_store::metric_value(self.db, &task.source_type, &date, &task.metric_bucket)?
                    .unwrap_or(0.0);
            let completed = task.threshold > 0.0 && value >= task.threshold;
            let score = if completed { task.weight } else { 0.0 };
            task_store::save_record(self.db, task.id, &date, value, completed, score, "AUTO")?;
            task_store::refresh_streak(self.db, task.id, &date, completed)?;
        }
        Ok(tasks.len())
    }

    /// `panel.task.sources`：内置源 + 自建源。
    pub fn sources(&self) -> Result<Value, String> {
        let mut items = Vec::new();
        for source in source::SourceType::ALL {
            let buckets: Vec<Value> = source::builtin_buckets(source)
                .iter()
                .map(|bucket| bucket_json(*bucket))
                .collect();
            items.push(json!({
                "sourceKey": source.name(),
                "displayName": source.display_name(),
                "groupName": GROUP_BUILTIN,
                "buckets": buckets,
            }));
        }
        for custom in source::custom_sources(self.db)? {
            items.push(json!({
                "sourceKey": custom.key(),
                "displayName": custom.display_name,
                "groupName": GROUP_CUSTOM,
                "buckets": [bucket_json(custom.bucket)],
            }));
        }
        Ok(Value::Array(items))
    }

    /// `panel.rule.list`：启用规则按应用分组，组按应用名（包名）排序。
    pub fn rule_groups(&self) -> Result<Value, String> {
        let rules = crate::services::rule_store::enabled_rules(self.db)?;
        let mut groups: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for rule in rules {
            let summary = ScheduleRule {
                windows: schedule::decode_windows(&rule.windows),
                start_date: rule.start_date.clone(),
                end_date: rule.end_date.clone(),
                repeat_type: RepeatType::from_name(&rule.repeat_type),
                weekdays: schedule::decode_weekdays(&rule.weekday_mask),
                anchor_day: rule.anchor_day,
                anchor_month: rule.anchor_month,
            };
            groups.entry(rule.package_name.clone()).or_default().push(json!({
                "id": rule.id,
                "sourceName": rule.source_name,
                "bucketName": rule.bucket_name,
                "summary": summary.summary(),
                "keywords": rule.include_keywords,
            }));
        }
        let result: Vec<Value> = groups
            .into_iter()
            .map(|(package_name, rules)| {
                json!({
                    "packageName": package_name,
                    "appLabel": package_name,
                    "rules": rules,
                })
            })
            .collect();
        Ok(Value::Array(result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-task-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Db::open(&path).expect("打开临时库失败")
    }

    fn draft() -> Value {
        json!({
            "id": 0,
            "title": "喝水",
            "sourceKey": "MANUAL",
            "bucket": "FLAG",
            "threshold": 1.0,
            "weight": 2.0,
            "remindLevel": "WEAK",
            "doneRemindLevel": "NONE",
            "doneToastEnabled": true,
            "windowOffsetMinutes": 99,
            "ruleId": 0,
            "timeSource": "INDEPENDENT",
            "enabled": true,
            "schedule": {
                "windows": [
                    { "startMinute": 540, "endMinute": 570 },
                    { "startMinute": 1080, "endMinute": 1110 }
                ],
                "startDate": "",
                "endDate": "",
                "repeatType": "WEEKLY",
                "weekdays": [1, 3, 5],
                "anchorDay": 1,
                "anchorMonth": 1
            }
        })
    }

    #[test]
    fn 默认草稿与_kotlin_逐字段一致() {
        let db = fixture();
        let dto = TaskService::new(&db).get(0).unwrap().unwrap();
        assert_eq!(dto["sourceKey"], "SCREEN_TIME");
        assert_eq!(dto["bucket"], "DURATION_MINUTES");
        assert_eq!(dto["threshold"], 30.0);
        assert_eq!(dto["windowOffsetMinutes"], 5);
        assert_eq!(dto["timeSource"], "FOLLOW_RULE");
        assert_eq!(dto["schedule"]["windows"][0]["endMinute"], 1440);
        assert_eq!(dto["schedule"]["repeatType"], "DAILY");
    }

    #[test]
    fn 保存校验文案与顺序() {
        let db = fixture();
        let service = TaskService::new(&db);

        let mut task = draft();
        task["title"] = json!("   ");
        assert_eq!(service.save(&task).unwrap_err(), "任务名称不能为空");

        let mut task = draft();
        task["threshold"] = json!(0);
        assert_eq!(service.save(&task).unwrap_err(), "阈值需为大于 0 的数字");

        let mut task = draft();
        task["weight"] = json!(-1);
        assert_eq!(service.save(&task).unwrap_err(), "权重需为大于 0 的数字");

        let mut task = draft();
        task["schedule"]["windows"] = json!([{ "startMinute": 600, "endMinute": 540 }]);
        assert_eq!(
            service.save(&task).unwrap_err(),
            "检测时段结束必须晚于开始"
        );

        let mut task = draft();
        task["sourceKey"] = json!("CUSTOM_99");
        assert_eq!(
            service.save(&task).unwrap_err(),
            "数据源已不存在：CUSTOM_99"
        );
    }

    #[test]
    fn 保存后读回并规范字段() {
        let db = fixture();
        let service = TaskService::new(&db);
        let id = service.save(&draft()).unwrap();
        assert!(id > 0);
        let dto = service.get(id).unwrap().expect("任务应存在");
        assert_eq!(dto["title"], "喝水");
        assert_eq!(dto["enabled"], true);
        assert_eq!(dto["timeSource"], "INDEPENDENT");
        assert_eq!(dto["windowOffsetMinutes"], 60);
        assert_eq!(dto["schedule"]["repeatType"], "WEEKLY");
        assert_eq!(dto["schedule"]["weekdays"], json!([1, 3, 5]));
        assert_eq!(dto["schedule"]["windows"].as_array().unwrap().len(), 2);
        assert!(service.get(999).unwrap().is_none());
    }

    #[test]
    fn 手动打卡写入记录与连击() {
        let db = fixture();
        let service = TaskService::new(&db);
        let id = service.save(&draft()).unwrap();

        let result = service.mark_done(id).unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["message"], Value::Null);

        // 当日已有采集值时拒绝
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO metric(sourceType,date,bucket,value,updatedAt) VALUES ('MANUAL',?,'FLAG',2.0,0)",
                [today()],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
        let rejected = service.mark_done(id).unwrap();
        assert_eq!(rejected["ok"], false);
        assert_eq!(rejected["message"], "今天已经采集到数据，不能手动完成");

        assert_eq!(service.mark_done(999).unwrap()["message"], "任务不存在");
    }

    #[test]
    fn 重新判定按阈值计分并维护连击() {
        let db = fixture();
        let service = TaskService::new(&db);
        let id = service.save(&draft()).unwrap();
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO metric(sourceType,date,bucket,value,updatedAt) VALUES ('MANUAL',?,'FLAG',1.0,0)",
                [today()],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();

        assert_eq!(service.reevaluate().unwrap(), 1);
        let (completed, score): (i64, f64) = db
            .with_writer(|conn| {
                conn.query_row(
                    "SELECT completed,score FROM daily_record WHERE taskId = ?",
                    [id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(completed, 1);
        assert_eq!(score, 2.0);
        let streak: i64 = db
            .with_writer(|conn| {
                conn.query_row(
                    "SELECT currentStreak FROM streak WHERE taskId = ?",
                    [id],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(streak, 1);
    }

    #[test]
    fn 数据源清单包含原生与自建两组() {
        let db = fixture();
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO custom_source(displayName,bucket,createdAt,updatedAt) VALUES ('喝水','COUNT',0,0)",
                [],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
        let sources = TaskService::new(&db).sources().unwrap();
        let items = sources.as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["sourceKey"], "SCREEN_TIME");
        assert_eq!(items[1]["sourceKey"], "MANUAL");
        assert_eq!(items[2]["groupName"], "自建");
        assert_eq!(items[2]["sourceKey"], "CUSTOM_1");
    }

    #[test]
    fn 规则按应用分组且只取启用项() {
        let db = fixture();
        let insert = |pkg: &str, enabled: i64| {
            db.with_writer(|conn| {
                conn.execute(
                    "INSERT INTO capture_rule(packageName,sourceName,bucketName,includeKeywords,\
                     excludeKeywords,timeRegex,windowStartMinute,windowEndMinute,dailyOnce,enabled,\
                     createdAt,windows,startDate,endDate,repeatType,weekdayMask,anchorDay,anchorMonth,\
                     updatedAt) \
                     VALUES (?,'MANUAL','FLAG','a,b','c','',0,1440,1,?,0,'0-1440','','','DAILY','',1,1,0)",
                    rusqlite::params![pkg, enabled],
                )
                .map_err(|error| error.to_string())?;
                Ok(())
            })
            .unwrap();
        };
        insert("com.b", 1);
        insert("com.a", 1);
        insert("com.a", 0);

        let groups = TaskService::new(&db).rule_groups().unwrap();
        let groups = groups.as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["packageName"], "com.a");
        assert_eq!(groups[0]["rules"].as_array().unwrap().len(), 1);
        assert_eq!(groups[0]["rules"][0]["summary"], "每日 · 全天");
        assert_eq!(groups[1]["packageName"], "com.b");
    }
}
