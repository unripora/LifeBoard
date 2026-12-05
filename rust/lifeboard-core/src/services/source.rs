//! 数据源标识与量纲（Phase 5.5）。
//!
//! 与 Kotlin `SourceType` / `MetricBucket` / `SourceKeys` 保持同一套 key 规则：
//! 内置源用枚举名，自建源用 `CUSTOM_{id}`，插件源用 `PLUGIN_{id}:{metric}`。
//! key 的拼接与反解只在本文件实现，业务层不得自行拼字符串。

use crate::db::Db;

/// 指标量纲，与 Kotlin `MetricBucket` 的枚举名、单位、中文名一致。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MetricBucket {
    DurationMinutes,
    SleepMinutes,
    Steps,
    Count,
    Flag,
}

impl MetricBucket {
    pub const ALL: [MetricBucket; 5] = [
        MetricBucket::DurationMinutes,
        MetricBucket::SleepMinutes,
        MetricBucket::Steps,
        MetricBucket::Count,
        MetricBucket::Flag,
    ];

    pub fn name(self) -> &'static str {
        match self {
            MetricBucket::DurationMinutes => "DURATION_MINUTES",
            MetricBucket::SleepMinutes => "SLEEP_MINUTES",
            MetricBucket::Steps => "STEPS",
            MetricBucket::Count => "COUNT",
            MetricBucket::Flag => "FLAG",
        }
    }

    /// 展示单位，与 Kotlin `MetricBucket.unit` 一致（FLAG 为空串）。
    pub fn unit(self) -> &'static str {
        match self {
            MetricBucket::DurationMinutes | MetricBucket::SleepMinutes => "分钟",
            MetricBucket::Steps => "步",
            MetricBucket::Count => "次",
            MetricBucket::Flag => "",
        }
    }

    /// 选择器上的中文名，与 Kotlin `bucketLabelOf` 一致。
    pub fn label(self) -> &'static str {
        match self {
            MetricBucket::DurationMinutes => "时长",
            MetricBucket::SleepMinutes => "睡眠",
            MetricBucket::Steps => "步数",
            MetricBucket::Count => "计数",
            MetricBucket::Flag => "完成情况",
        }
    }

    pub fn from_name(name: &str) -> Option<MetricBucket> {
        Self::ALL.into_iter().find(|item| item.name() == name)
    }
}

/// 内置数据源，只包含软件自身就能给出的能力。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceType {
    ScreenTime,
    Manual,
}

impl SourceType {
    pub const ALL: [SourceType; 2] = [SourceType::ScreenTime, SourceType::Manual];

    pub fn name(self) -> &'static str {
        match self {
            SourceType::ScreenTime => "SCREEN_TIME",
            SourceType::Manual => "MANUAL",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            SourceType::ScreenTime => "屏幕使用",
            SourceType::Manual => "手动打卡",
        }
    }

    pub fn from_name(name: &str) -> Option<SourceType> {
        Self::ALL.into_iter().find(|item| item.name() == name)
    }

    pub fn default_bucket(self) -> MetricBucket {
        match self {
            SourceType::ScreenTime => MetricBucket::DurationMinutes,
            SourceType::Manual => MetricBucket::Flag,
        }
    }
}

/// 某内置源可选的量纲，与 Kotlin `SOURCE_BUCKETS` 一致。
pub fn builtin_buckets(source: SourceType) -> &'static [MetricBucket] {
    match source {
        SourceType::ScreenTime => &[MetricBucket::DurationMinutes],
        SourceType::Manual => &[MetricBucket::Flag],
    }
}

const CUSTOM_PREFIX: &str = "CUSTOM_";
const PLUGIN_PREFIX: &str = "PLUGIN_";
const PLUGIN_SEPARATOR: char = ':';

/// `CUSTOM_12` → `12`；不是自建源返回 `None`。
pub fn parse_custom_id(key: &str) -> Option<i64> {
    key.strip_prefix(CUSTOM_PREFIX)?.parse::<i64>().ok()
}

/// `PLUGIN_dev.foo:steps` → `(pluginId, metricKey)`；非法键返回 `None`。
pub fn parse_plugin_key(key: &str) -> Option<(String, String)> {
    let body = key.strip_prefix(PLUGIN_PREFIX)?;
    if body.matches(PLUGIN_SEPARATOR).count() != 1 {
        return None;
    }
    let separator = body.find(PLUGIN_SEPARATOR)?;
    let plugin_id = &body[..separator];
    let metric_key = &body[separator + 1..];
    if plugin_id.is_empty() || metric_key.is_empty() {
        return None;
    }
    Some((plugin_id.to_string(), metric_key.to_string()))
}

/// 解析后的数据源引用。
#[derive(Debug, Clone)]
pub struct ResolvedSource {
    pub key: String,
    pub bucket: MetricBucket,
    /// 内置源时给出具体类型；自建源与插件源为 `None`。
    pub builtin: Option<SourceType>,
}

impl ResolvedSource {
    pub fn is_custom(&self) -> bool {
        self.builtin.is_none() && parse_custom_id(&self.key).is_some()
    }
}

/// 只解析内置源，不查库。
pub fn resolve_builtin(key: &str) -> Option<ResolvedSource> {
    let source = SourceType::from_name(key)?;
    Some(ResolvedSource {
        key: key.to_string(),
        bucket: source.default_bucket(),
        builtin: Some(source),
    })
}

/// 完整解析：内置 → 自建 → 插件 → 失败。
///
/// 插件源当前一律视为不可解析：Rust Core 还没有装配插件指标注册表，
/// 与 Kotlin 桌面端 `pluginMetrics()` 返回空 Map 时的行为一致。
pub fn resolve_source(db: &Db, key: &str) -> Result<ResolvedSource, String> {
    if let Some(builtin) = resolve_builtin(key) {
        return Ok(builtin);
    }
    if let Some(id) = parse_custom_id(key) {
        if let Some(bucket_name) = custom_source_bucket(db, id)? {
            return Ok(ResolvedSource {
                key: key.to_string(),
                bucket: MetricBucket::from_name(&bucket_name).unwrap_or(MetricBucket::Count),
                builtin: None,
            });
        }
    }
    Err(format!("数据源已不存在：{key}"))
}

/// 该源允许的量纲集合。
pub fn allowed_buckets(source: &ResolvedSource) -> Vec<MetricBucket> {
    match source.builtin {
        Some(builtin) => builtin_buckets(builtin).to_vec(),
        None => vec![source.bucket],
    }
}

/// 量纲纠正：必须在源支持的集合内，否则退回该源的首个可用桶。
pub fn resolve_bucket(source: &ResolvedSource, name: &str) -> MetricBucket {
    let allowed = allowed_buckets(source);
    MetricBucket::from_name(name)
        .filter(|bucket| allowed.contains(bucket))
        .unwrap_or(allowed[0])
}

/// 用户自建数据源。
#[derive(Debug, Clone)]
pub struct CustomSource {
    pub id: i64,
    pub display_name: String,
    pub bucket: MetricBucket,
}

impl CustomSource {
    /// 写进 `metric.sourceType` 的键。
    pub fn key(&self) -> String {
        format!("{CUSTOM_PREFIX}{}", self.id)
    }
}

/// 全部自建源，顺序与 Kotlin `selectAllCustomSources` 一致（`createdAt` 升序）。
pub fn custom_sources(db: &Db) -> Result<Vec<CustomSource>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare("SELECT id,displayName,bucket FROM custom_source ORDER BY createdAt ASC")
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                let bucket_name: String = row.get(2)?;
                Ok(CustomSource {
                    id: row.get(0)?,
                    display_name: row.get(1)?,
                    bucket: MetricBucket::from_name(&bucket_name).unwrap_or(MetricBucket::Count),
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    })
}

fn custom_source_bucket(db: &Db, id: i64) -> Result<Option<String>, String> {
    db.with_writer(|conn| {
        let mut stmt = conn
            .prepare("SELECT bucket FROM custom_source WHERE id = ?")
            .map_err(|error| error.to_string())?;
        let mut rows = stmt.query([id]).map_err(|error| error.to_string())?;
        match rows.next().map_err(|error| error.to_string())? {
            Some(row) => Ok(Some(row.get(0).map_err(|error| error.to_string())?)),
            None => Ok(None),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-source-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Db::open(&path).expect("打开临时库失败")
    }

    #[test]
    fn 内置源按枚举名解析() {
        let source = resolve_builtin("SCREEN_TIME").expect("应识别屏幕使用");
        assert_eq!(source.bucket, MetricBucket::DurationMinutes);
        let manual = resolve_builtin("MANUAL").expect("应识别手动打卡");
        assert_eq!(manual.bucket, MetricBucket::Flag);
        assert!(resolve_builtin("UNKNOWN").is_none());
    }

    #[test]
    fn 自建源查库解析且未知源报错() {
        let db = fixture();
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO custom_source(id,displayName,bucket,createdAt,updatedAt) VALUES (7,'喝水','COUNT',0,0)",
                [],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();

        let source = resolve_source(&db, "CUSTOM_7").unwrap();
        assert_eq!(source.bucket, MetricBucket::Count);
        assert!(source.is_custom());

        let error = resolve_source(&db, "CUSTOM_99").unwrap_err();
        assert!(error.contains("数据源已不存在"), "实际错误：{error}");
        assert!(resolve_source(&db, "PLUGIN_dev.foo:steps").is_err());
        assert!(resolve_source(&db, "UNKNOWN").is_err());
    }

    #[test]
    fn 自定义与插件键解析() {
        assert_eq!(parse_custom_id("CUSTOM_12"), Some(12));
        assert_eq!(parse_custom_id("CUSTOM_x"), None);
        assert_eq!(parse_custom_id("SCREEN_TIME"), None);

        let parsed = parse_plugin_key("PLUGIN_dev.foo:steps").unwrap();
        assert_eq!(parsed.0, "dev.foo");
        assert_eq!(parsed.1, "steps");
        assert!(parse_plugin_key("PLUGIN_a:b:c").is_none());
        assert!(parse_plugin_key("PLUGIN_:x").is_none());
        assert!(parse_plugin_key("dev.foo:steps").is_none());
    }

    #[test]
    fn 量纲纠正回落到源支持的首项() {
        let builtin = resolve_builtin("SCREEN_TIME").unwrap();
        assert_eq!(resolve_bucket(&builtin, "FLAG"), MetricBucket::DurationMinutes);
        assert_eq!(
            resolve_bucket(&builtin, "DURATION_MINUTES"),
            MetricBucket::DurationMinutes
        );

        let custom = ResolvedSource {
            key: "CUSTOM_1".to_string(),
            bucket: MetricBucket::Steps,
            builtin: None,
        };
        assert_eq!(resolve_bucket(&custom, "COUNT"), MetricBucket::Steps);
        assert_eq!(resolve_bucket(&custom, "STEPS"), MetricBucket::Steps);
    }

    #[test]
    fn 自建源列表按写入顺序返回() {
        let db = fixture();
        db.with_writer(|conn| {
            conn.execute(
                "INSERT INTO custom_source(displayName,bucket,createdAt,updatedAt) VALUES ('A','COUNT',0,0)",
                [],
            )
            .map_err(|error| error.to_string())?;
            conn.execute(
                "INSERT INTO custom_source(displayName,bucket,createdAt,updatedAt) VALUES ('B','FLAG',0,0)",
                [],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
        let sources = custom_sources(&db).unwrap();
        assert_eq!(sources.len(), 2);
        assert_eq!(sources[1].display_name, "B");
        assert_eq!(sources[1].bucket, MetricBucket::Flag);
    }
}
