//! 仪表盘页签与卡片（Phase 5.1 第一个业务域）。
//!
//! 与 Kotlin `PanelService` + `DashboardLayout` + `DashboardCards` 同一语义：
//! 默认布局只在页签表为空时写入（同事务判空），内置页签不能删、只能隐藏或调序；
//! 卡片判重与“能不能放卡”的规则在此集中，避免前后端各写一份。
//!
//! 本域只做库内读写，不含概览/图表读数——那些依赖面板后端装配，Phase 5 后续补。

use crate::db::Db;
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicU64, Ordering};

/// 内置页签：`(tabId, route, 默认名)`，顺序即首次安装顺序。
/// 「指标」已并入规则页（数据指标卡片），不再作为独立页签。
pub const BUILTIN_TABS: [(&str, &str, &str); 7] = [
    ("builtin_panel", "panel", "面板"),
    ("builtin_rules", "rules", "规则"),
    ("builtin_trend", "trend", "趋势"),
    ("builtin_tasks", "tasks", "任务"),
    ("builtin_devtools", "devtools", "开发与检测"),
    ("builtin_plugin", "plugin", "插件"),
    ("builtin_settings", "settings", "设置"),
];

/// 面板页签 id：默认卡片全部挂在这里。
pub const TAB_ID_PANEL: &str = "builtin_panel";

/// 已下线的内置页签，启动时清理。
pub const RETIRED_TAB_IDS: [&str; 5] = [
    "builtin_remote",
    "builtin_remind",
    "builtin_notice",
    "builtin_debug",
    "builtin_metrics",
];

/// 默认卡片类型（顺序即落库顺序）。
pub const DEFAULT_CARDS: [&str; 4] = ["SCORE", "TODO", "WEEK", "SOURCE_HEALTH"];

/// 页签名最大长度（与 Kotlin `MAX_TAB_NAME_LENGTH` 一致）。
pub const MAX_TAB_NAME_LENGTH: usize = 20;

const CARD_TYPES: [&str; 8] = [
    "SCORE",
    "TODO",
    "WEEK",
    "SOURCE_HEALTH",
    "METRIC",
    "CHART",
    "PLUGIN_WIDGET",
    "RESOURCE",
];

/// 可添加到页签的卡片类型（插件卡片走配置判重，单独处理）。
const OFFERABLE: [&str; 7] = [
    "SCORE",
    "TODO",
    "WEEK",
    "SOURCE_HEALTH",
    "METRIC",
    "CHART",
    "RESOURCE",
];

/// 与 Kotlin `validateTabName` 一致：去空白、非空、不超过 20 字符。
pub fn validate_tab_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_TAB_NAME_LENGTH {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 内置页签的路由；认不出返回 `None`（用户页签或已下线）。
fn route_of(tab_id: &str) -> Option<&'static str> {
    BUILTIN_TABS
        .iter()
        .find(|(id, _, _)| *id == tab_id)
        .map(|(_, route, _)| *route)
}

fn is_builtin(tab_id: &str) -> bool {
    route_of(tab_id).is_some()
}

/// 这个页签能否放卡片：内置页签里只有面板是卡片容器，其余是完整页面。
pub fn is_card_tab(tab_id: &str) -> bool {
    match route_of(tab_id) {
        Some(_) => tab_id == TAB_ID_PANEL,
        None => true,
    }
}

fn parse_type(raw: &str) -> Option<&'static str> {
    CARD_TYPES.iter().copied().find(|name| *name == raw)
}

fn is_chart_type(raw: &str) -> bool {
    matches!(raw, "LINE" | "COLUMN" | "AREA" | "SCATTER" | "PIE" | "RING" | "HEATMAP")
}

/// 图表配置是否可渲染（与 Kotlin `ChartConfigCodec.decode + isRenderable` 同口径）。
pub fn chart_config_renderable(raw: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    let Some(object) = value.as_object() else {
        return false;
    };
    // 高版本配置按未知处理：字段含义可能已变
    if int_lenient(object, "v") > 3 {
        return false;
    }
    let Some(chart_type) = object.get("type").and_then(Value::as_str) else {
        return false;
    };
    if !is_chart_type(chart_type) {
        return false;
    }
    let time_window = int_lenient(object, "timeWindow");
    let time_window = if time_window == 0 { 30 } else { time_window };
    if !matches!(time_window, 7 | 30 | 90) {
        return false;
    }
    let series: Vec<&Map<String, Value>> = object
        .get("series")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_object).collect())
        .unwrap_or_default();
    let usable = |item: &Map<String, Value>| {
        let source = item.get("source").and_then(Value::as_str).unwrap_or("");
        let metric = item.get("metric").and_then(Value::as_str).unwrap_or("");
        !source.trim().is_empty() && !metric.trim().is_empty()
    };
    match chart_type {
        "LINE" | "COLUMN" | "AREA" | "SCATTER" => !series.is_empty() && series.iter().all(|s| usable(s)),
        "PIE" => object
            .get("categorySource")
            .and_then(Value::as_str)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false),
        "RING" => !series.is_empty() && series.iter().all(|s| usable(s)),
        "HEATMAP" => series.len() == 1 && series.iter().all(|s| usable(s)),
        _ => false,
    }
}

fn int_lenient(object: &Map<String, Value>, key: &str) -> i64 {
    match object.get(key) {
        Some(Value::Number(number)) => number.as_i64().unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse().unwrap_or(0),
        _ => 0,
    }
}

/// 插件卡片配置里的 `(pluginId, instanceId, widgetId)`。
///
/// `instanceId` 缺省视为默认实例，兼容升级前添加的老卡片。
fn plugin_widget_identity(raw: &str) -> Option<(String, String, String)> {
    let object: Map<String, Value> = serde_json::from_str(raw).ok()?;
    let read = |key: &str| {
        object
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    let plugin_id = read("pluginId")?;
    let widget_id = read("widgetId")?;
    let instance_id = read("instanceId").unwrap_or_default();
    Some((plugin_id, instance_id, widget_id))
}

#[derive(Debug, Clone)]
pub struct DashboardTab {
    pub tab_id: String,
    pub name: String,
    pub order: i64,
    pub is_builtin: bool,
    pub enabled: bool,
}

impl DashboardTab {
    fn to_json(&self) -> Value {
        json!({
            "tabId": self.tab_id,
            "name": self.name,
            "order": self.order,
            "isBuiltin": self.is_builtin,
            "enabled": self.enabled,
            "route": route_of(&self.tab_id),
        })
    }
}

#[derive(Debug, Clone)]
pub struct DashboardCard {
    pub card_id: String,
    pub card_type: String,
    pub source_key: Option<String>,
    pub metric_key: Option<String>,
    /// 指标卡绑定的账号实例；`None` / 空串都表示默认账号
    pub instance_id: Option<String>,
    pub order: i64,
    pub tab_id: String,
    pub config_json: Option<String>,
    pub enabled: bool,
}

impl DashboardCard {
    fn to_json(&self) -> Value {
        json!({
            "cardId": self.card_id,
            "type": self.card_type,
            "tabId": self.tab_id,
            "order": self.order,
            "sourceKey": self.source_key,
            "metricKey": self.metric_key,
            "instanceId": self.instance_id,
            "configJson": self.config_json,
            "enabled": self.enabled,
        })
    }
}

/// 仪表盘读写入口。
pub struct DashboardService<'a> {
    db: &'a Db,
}

impl<'a> DashboardService<'a> {
    pub fn new(db: &'a Db) -> Self {
        Self { db }
    }

    /// `panel.list`：一次返回全部页签与页签→卡片。
    pub fn panel_list(&self) -> Result<Value, String> {
        self.ensure_defaults()?;
        let tabs = self.tabs()?;
        let mut cards_by_tab = Map::new();
        for tab in &tabs {
            let cards: Vec<Value> = self
                .cards(&tab.tab_id)?
                .into_iter()
                .map(|card| card.to_json())
                .collect();
            cards_by_tab.insert(tab.tab_id.clone(), Value::Array(cards));
        }
        let tab_values: Vec<Value> = tabs.iter().map(DashboardTab::to_json).collect();
        Ok(json!({ "tabs": tab_values, "cardsByTab": cards_by_tab }))
    }

    /// 首次读取时写入默认布局（判空与写入同事务）。
    pub fn ensure_defaults(&self) -> Result<(), String> {
        self.db.with_writer(|conn| {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            let count: i64 = tx
                .query_row("SELECT count(*) FROM dashboard_tab", [], |row| row.get(0))
                .map_err(|e| e.to_string())?;
            if count == 0 {
                for (index, (tab_id, _, name)) in BUILTIN_TABS.iter().enumerate() {
                    tx.execute(
                        "INSERT OR REPLACE INTO dashboard_tab(tabId,name,`order`,isBuiltin,enabled,updatedAt) \
                         VALUES (?,?,?,?,1,CAST(strftime('%s','now') AS INTEGER) * 1000)",
                        rusqlite::params![tab_id, name, index as i64, 1],
                    )
                    .map_err(|e| e.to_string())?;
                }
                for (index, card_type) in DEFAULT_CARDS.iter().enumerate() {
                    tx.execute(
                        "INSERT OR REPLACE INTO dashboard_card(cardId,type,sourceKey,metricKey,\
                         `order`,tabId,configJson,enabled,updatedAt) \
                         VALUES (?,?,NULL,NULL,?,?,NULL,1,CAST(strftime('%s','now') AS INTEGER) * 1000)",
                        rusqlite::params![
                            format!("default_{}", card_type.to_lowercase()),
                            card_type,
                            index as i64,
                            TAB_ID_PANEL
                        ],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
            // 老用户补齐新增的内置页签：只补缺失项，不改动用户已调整的顺序与名称
            let mut next_order: i64 = tx
                .query_row(
                    "SELECT COALESCE(MAX(`order`), -1) + 1 FROM dashboard_tab",
                    [],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            for (tab_id, _, name) in BUILTIN_TABS {
                let exists: i64 = tx
                    .query_row(
                        "SELECT COUNT(*) FROM dashboard_tab WHERE tabId = ?",
                        [tab_id],
                        |row| row.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                if exists == 0 {
                    tx.execute(
                        "INSERT INTO dashboard_tab(tabId,name,`order`,isBuiltin,enabled,updatedAt) \
                         VALUES (?,?,?,?,1,CAST(strftime('%s','now') AS INTEGER) * 1000)",
                        rusqlite::params![tab_id, name, next_order, 1],
                    )
                    .map_err(|e| e.to_string())?;
                    next_order += 1;
                }
            }
            for retired in RETIRED_TAB_IDS {
                tx.execute("DELETE FROM dashboard_tab WHERE tabId = ?", [retired])
                    .map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn tabs(&self) -> Result<Vec<DashboardTab>, String> {
        self.db.with_writer(|conn| {
            let mut stmt = conn
                .prepare("SELECT tabId,name,`order`,isBuiltin,enabled FROM dashboard_tab ORDER BY `order` ASC")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(DashboardTab {
                        tab_id: row.get(0)?,
                        name: row.get(1)?,
                        order: row.get(2)?,
                        is_builtin: row.get::<_, i64>(3)? != 0,
                        enabled: row.get::<_, i64>(4)? != 0,
                    })
                })
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
        })
    }

    pub fn tab(&self, tab_id: &str) -> Result<Option<DashboardTab>, String> {
        Ok(self.tabs()?.into_iter().find(|tab| tab.tab_id == tab_id))
    }

    pub fn cards(&self, tab_id: &str) -> Result<Vec<DashboardCard>, String> {
        self.db.with_writer(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT cardId,type,sourceKey,metricKey,instanceId,`order`,tabId,configJson,enabled \
                     FROM dashboard_card WHERE tabId = ? ORDER BY `order` ASC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([tab_id], |row| {
                    Ok(DashboardCard {
                        card_id: row.get(0)?,
                        card_type: row.get(1)?,
                        source_key: row.get(2)?,
                        metric_key: row.get(3)?,
                        instance_id: row.get(4)?,
                        order: row.get(5)?,
                        tab_id: row.get(6)?,
                        config_json: row.get(7)?,
                        enabled: row.get::<_, i64>(8)? != 0,
                    })
                })
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
        })
    }

    pub fn create_tab(&self, name: &str) -> Result<Option<String>, String> {
        let Some(trimmed) = validate_tab_name(name) else {
            return Ok(None);
        };
        let id = format!("user_{}", now_millis());
        let order = self.tabs()?.iter().map(|tab| tab.order).max().unwrap_or(-1) + 1;
        self.db.with_writer(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO dashboard_tab(tabId,name,`order`,isBuiltin,enabled,updatedAt) \
                 VALUES (?,?,?,0,1,CAST(strftime('%s','now') AS INTEGER) * 1000)",
                rusqlite::params![id, trimmed, order],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })?;
        Ok(Some(id))
    }

    pub fn rename_tab(&self, tab_id: &str, name: &str) -> Result<bool, String> {
        let Some(trimmed) = validate_tab_name(name) else {
            return Ok(false);
        };
        if self.tab(tab_id)?.is_none() {
            return Ok(false);
        }
        self.db.with_writer(|conn| {
            conn.execute(
                "UPDATE dashboard_tab \
                 SET name = ?, updatedAt = CAST(strftime('%s','now') AS INTEGER) * 1000 \
                 WHERE tabId = ?",
                rusqlite::params![trimmed, tab_id],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })?;
        Ok(true)
    }

    pub fn delete_tab(&self, tab_id: &str) -> Result<bool, String> {
        let Some(tab) = self.tab(tab_id)? else {
            return Ok(false);
        };
        if tab.is_builtin {
            return Ok(false);
        }
        self.db.with_writer(|conn| {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            let deleted = tx.execute("DELETE FROM dashboard_tab WHERE tabId = ?", [tab_id])
                .map_err(|e| e.to_string())?;
            if deleted > 0 {
                super::sync::deletion::record_key_delete(&tx, "dashboard_tab", tab_id)
                    .map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())
        })?;
        Ok(true)
    }

    pub fn move_tab(&self, tab_id: &str, to: i64) -> Result<bool, String> {
        let mut tabs = self.tabs()?;
        let Some(from) = tabs.iter().position(|tab| tab.tab_id == tab_id) else {
            return Ok(false);
        };
        let target = to.clamp(0, tabs.len() as i64 - 1) as usize;
        if from == target {
            return Ok(true);
        }
        let tab = tabs.remove(from);
        tabs.insert(target, tab);
        self.db.with_writer(|conn| {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            for (index, tab) in tabs.iter().enumerate() {
                tx.execute(
                    "UPDATE dashboard_tab \
                     SET `order` = ?, updatedAt = CAST(strftime('%s','now') AS INTEGER) * 1000 \
                     WHERE tabId = ?",
                    rusqlite::params![index as i64, tab.tab_id],
                )
                .map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())?;
            Ok(())
        })?;
        Ok(true)
    }

    pub fn set_tab_enabled(&self, tab_id: &str, enabled: bool) -> Result<bool, String> {
        if self.tab(tab_id)?.is_none() {
            return Ok(false);
        }
        self.db.with_writer(|conn| {
            conn.execute(
                "UPDATE dashboard_tab \
                 SET enabled = ?, updatedAt = CAST(strftime('%s','now') AS INTEGER) * 1000 \
                 WHERE tabId = ?",
                rusqlite::params![i64::from(enabled), tab_id],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })?;
        Ok(true)
    }

    /// `panel.tab.restore`：表空则重建默认；否则只重新打开内置页签。
    pub fn restore_tabs(&self) -> Result<bool, String> {
        if self.tabs()?.is_empty() {
            self.ensure_defaults()?;
            return Ok(true);
        }
        self.db.with_writer(|conn| {
            conn.execute(
                "UPDATE dashboard_tab \
                 SET enabled = 1, updatedAt = CAST(strftime('%s','now') AS INTEGER) * 1000 \
                 WHERE isBuiltin = 1",
                [],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })?;
        Ok(true)
    }

    /// `panel.card.add`：返回 `(ok, message)`。
    pub fn add_card(
        &self,
        tab_id: &str,
        card_type: &str,
        source_key: Option<&str>,
        metric_key: Option<&str>,
        instance_id: Option<&str>,
        config_json: Option<&str>,
    ) -> Result<(bool, Option<String>), String> {
        if !is_card_tab(tab_id) {
            return Ok((false, Some("这个页签不能放卡片".to_string())));
        }
        let Some(parsed) = parse_type(card_type) else {
            return Ok((false, Some(format!("未知的卡片类型：{card_type}"))));
        };
        if parsed == "PLUGIN_WIDGET" {
            return self.add_plugin_widget_card(tab_id, config_json);
        }
        if !OFFERABLE.contains(&parsed) {
            return Ok((false, Some("这种卡片不能添加到页签".to_string())));
        }
        if parsed == "METRIC" && source_key.map(str::trim).unwrap_or("").is_empty() {
            return Ok((false, Some("指标卡需要先选择数据源".to_string())));
        }
        if parsed == "CHART" {
            let Some(raw) = config_json else {
                return Ok((false, Some("图表卡需要先完成配置".to_string())));
            };
            if !chart_config_renderable(raw) {
                return Ok((false, Some("图表配置不完整或已损坏".to_string())));
            }
        }
        let existing = self.cards(tab_id)?;
        if is_duplicate(parsed, source_key, metric_key, instance_id, &existing) {
            return Ok((false, Some("这个页签里已经有同样的卡片了".to_string())));
        }
        let order = existing.iter().map(|card| card.order).max().unwrap_or(-1) + 1;
        let card = DashboardCard {
            card_id: next_card_id(&parsed.to_lowercase()),
            card_type: parsed.to_string(),
            source_key: (parsed == "METRIC").then(|| source_key.unwrap_or("").to_string()),
            metric_key: (parsed == "METRIC").then(|| metric_key.unwrap_or("").to_string()),
            // 列是 NOT NULL DEFAULT ''：默认账号必须写空串，写 NULL 会被 OR IGNORE 静默吞掉
            instance_id: Some(instance_id.map(str::trim).unwrap_or("").to_string()),
            order,
            tab_id: tab_id.to_string(),
            config_json: (parsed == "CHART").then(|| config_json.unwrap_or("").to_string()),
            enabled: true,
        };
        match self.insert_card_ignore(&card)? {
            true => Ok((true, None)),
            false => Ok((false, Some("卡片已存在，未能添加".to_string()))),
        }
    }

    fn add_plugin_widget_card(
        &self,
        tab_id: &str,
        config_json: Option<&str>,
    ) -> Result<(bool, Option<String>), String> {
        let Some(raw) = config_json else {
            return Ok((false, Some("插件卡片缺少插件或卡片标识".to_string())));
        };
        let Some((plugin_id, instance_id, widget_id)) = plugin_widget_identity(raw) else {
            return Ok((false, Some("插件卡片缺少插件或卡片标识".to_string())));
        };
        let existing = self.cards(tab_id)?;
        let duplicate = existing.iter().any(|card| {
            card.card_type == "PLUGIN_WIDGET"
                && card
                    .config_json
                    .as_deref()
                    .and_then(plugin_widget_identity)
                    .map(|(p, i, w)| p == plugin_id && i == instance_id && w == widget_id)
                    .unwrap_or(false)
        });
        if duplicate {
            return Ok((false, Some("这个页签里已经有同样的插件卡片了".to_string())));
        }
        let order = existing.iter().map(|card| card.order).max().unwrap_or(-1) + 1;
        let card = DashboardCard {
            card_id: next_card_id("widget"),
            card_type: "PLUGIN_WIDGET".to_string(),
            source_key: None,
            metric_key: None,
            instance_id: Some(instance_id),
            order,
            tab_id: tab_id.to_string(),
            config_json: Some(raw.to_string()),
            enabled: true,
        };
        match self.insert_card_ignore(&card)? {
            true => Ok((true, None)),
            false => Ok((false, Some("卡片已存在，未能添加".to_string()))),
        }
    }

    fn insert_card_ignore(&self, card: &DashboardCard) -> Result<bool, String> {
        self.db.with_writer(|conn| {
            let affected = conn
                .execute(
                    "INSERT OR IGNORE INTO dashboard_card(cardId,type,sourceKey,metricKey,instanceId,`order`,tabId,configJson,enabled,updatedAt) \
                     VALUES (?,?,?,?,?,?,?,?,?,CAST(strftime('%s','now') AS INTEGER) * 1000)",
                    rusqlite::params![
                        card.card_id,
                        card.card_type,
                        card.source_key,
                        card.metric_key,
                        card.instance_id,
                        card.order,
                        card.tab_id,
                        card.config_json,
                        i64::from(card.enabled)
                    ],
                )
                .map_err(|e| e.to_string())?;
            Ok(affected > 0)
        })
    }

    pub fn save_card(&self, card: &DashboardCard) -> Result<(), String> {
        self.db.with_writer(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO dashboard_card(cardId,type,sourceKey,metricKey,instanceId,`order`,tabId,configJson,enabled,updatedAt) \
                 VALUES (?,?,?,?,?,?,?,?,?,CAST(strftime('%s','now') AS INTEGER) * 1000)",
                rusqlite::params![
                    card.card_id,
                    card.card_type,
                    card.source_key,
                    card.metric_key,
                    card.instance_id,
                    card.order,
                    card.tab_id,
                    card.config_json,
                    i64::from(card.enabled)
                ],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn delete_card(&self, tab_id: &str, card_id: &str) -> Result<bool, String> {
        let cards = self.cards(tab_id)?;
        if !cards.iter().any(|card| card.card_id == card_id) {
            return Ok(false);
        }
        self.db.with_writer(|conn| {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            let deleted = tx.execute("DELETE FROM dashboard_card WHERE cardId = ?", [card_id])
                .map_err(|e| e.to_string())?;
            if deleted > 0 {
                super::sync::deletion::record_key_delete(&tx, "dashboard_card", card_id)
                    .map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())
        })?;
        self.rewrite_card_order(tab_id)?;
        Ok(true)
    }

    fn rewrite_card_order(&self, tab_id: &str) -> Result<(), String> {
        let cards = self.cards(tab_id)?;
        self.db.with_writer(|conn| {
            for (index, card) in cards.iter().enumerate() {
                if card.order != index as i64 {
                    conn.execute(
                        "UPDATE dashboard_card \
                         SET `order` = ?, updatedAt = CAST(strftime('%s','now') AS INTEGER) * 1000 \
                         WHERE cardId = ?",
                        rusqlite::params![index as i64, card.card_id],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
            Ok(())
        })
    }

    pub fn set_card_enabled(&self, card_id: &str, enabled: bool) -> Result<bool, String> {
        let exists = self.tabs()?.iter().any(|tab| {
            self.cards(&tab.tab_id)
                .map(|cards| cards.iter().any(|card| card.card_id == card_id))
                .unwrap_or(false)
        });
        if !exists {
            return Ok(false);
        }
        self.db.with_writer(|conn| {
            conn.execute(
                "UPDATE dashboard_card \
                 SET enabled = ?, updatedAt = CAST(strftime('%s','now') AS INTEGER) * 1000 \
                 WHERE cardId = ?",
                rusqlite::params![i64::from(enabled), card_id],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })?;
        Ok(true)
    }

    pub fn move_card(&self, tab_id: &str, card_id: &str, to: i64) -> Result<bool, String> {
        let mut cards = self.cards(tab_id)?;
        let Some(from) = cards.iter().position(|card| card.card_id == card_id) else {
            return Ok(false);
        };
        let target = to.clamp(0, cards.len() as i64 - 1) as usize;
        if from == target {
            return Ok(true);
        }
        let card = cards.remove(from);
        cards.insert(target, card);
        self.db.with_writer(|conn| {
            for (index, card) in cards.iter().enumerate() {
                conn.execute(
                    "UPDATE dashboard_card \
                     SET `order` = ?, updatedAt = CAST(strftime('%s','now') AS INTEGER) * 1000 \
                     WHERE cardId = ?",
                    rusqlite::params![index as i64, card.card_id],
                )
                .map_err(|e| e.to_string())?;
            }
            Ok(())
        })?;
        Ok(true)
    }

    pub fn move_card_to_tab(
        &self,
        card_id: &str,
        from_tab_id: &str,
        to_tab_id: &str,
    ) -> Result<bool, String> {
        if from_tab_id == to_tab_id || !is_card_tab(to_tab_id) {
            return Ok(false);
        }
        let Some(mut card) = self
            .cards(from_tab_id)?
            .into_iter()
            .find(|card| card.card_id == card_id)
        else {
            return Ok(false);
        };
        let Some(parsed) = parse_type(&card.card_type) else {
            return Ok(false);
        };
        let target = self.cards(to_tab_id)?;
        if is_duplicate(
            parsed,
            card.source_key.as_deref(),
            card.metric_key.as_deref(),
            card.instance_id.as_deref(),
            &target,
        ) {
            return Ok(false);
        }
        card.tab_id = to_tab_id.to_string();
        card.order = target.iter().map(|row| row.order).max().unwrap_or(-1) + 1;
        self.save_card(&card)?;
        self.rewrite_card_order(from_tab_id)?;
        Ok(true)
    }

    pub fn update_card_config(
        &self,
        tab_id: &str,
        card_id: &str,
        config_json: &str,
    ) -> Result<bool, String> {
        let Some(mut card) = self
            .cards(tab_id)?
            .into_iter()
            .find(|card| card.card_id == card_id)
        else {
            return Ok(false);
        };
        if card.card_type == "CHART" && !chart_config_renderable(config_json) {
            return Ok(false);
        }
        card.config_json = Some(config_json.to_string());
        self.save_card(&card)?;
        Ok(true)
    }

    pub fn rebind_metric_card(
        &self,
        tab_id: &str,
        card_id: &str,
        source_key: &str,
        metric_key: Option<&str>,
        instance_id: Option<&str>,
    ) -> Result<bool, String> {
        if source_key.trim().is_empty() {
            return Ok(false);
        }
        let cards = self.cards(tab_id)?;
        let Some(mut card) = cards.iter().find(|card| card.card_id == card_id).cloned() else {
            return Ok(false);
        };
        if card.card_type != "METRIC" {
            return Ok(false);
        }
        let others: Vec<DashboardCard> = cards
            .into_iter()
            .filter(|row| row.card_id != card_id)
            .collect();
        if is_duplicate("METRIC", Some(source_key), metric_key, instance_id, &others) {
            return Ok(false);
        }
        card.source_key = Some(source_key.to_string());
        card.metric_key = metric_key.map(str::to_string);
        card.instance_id = Some(instance_id.unwrap_or("").trim().to_string());
        self.save_card(&card)?;
        Ok(true)
    }
}

/// 与 Kotlin `DashboardCards.isDuplicate` 同口径。
fn is_duplicate(
    card_type: &str,
    source_key: Option<&str>,
    metric_key: Option<&str>,
    instance_id: Option<&str>,
    existing: &[DashboardCard],
) -> bool {
    if card_type == "CHART" || card_type == "PLUGIN_WIDGET" {
        return false;
    }
    if card_type != "METRIC" {
        return existing.iter().any(|card| card.card_type == card_type);
    }
    let source = source_key.map(str::trim).filter(|value| !value.is_empty());
    let metric = metric_key.map(str::trim).filter(|value| !value.is_empty());
    let instance = instance_id.map(str::trim).unwrap_or("");
    existing.iter().any(|card| {
        card.card_type == "METRIC"
            && card.source_key.as_deref().map(str::trim).filter(|v| !v.is_empty()) == source
            && card.metric_key.as_deref().map(str::trim).filter(|v| !v.is_empty()) == metric
            && card.instance_id.as_deref().map(str::trim).unwrap_or("") == instance
    })
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

/// 卡片 id：毫秒时间戳 + 进程内序号 + 类型后缀。
///
/// 只靠毫秒会撞 id——同一毫秒内连续加两张卡（例如测试或快速点击）时，
/// 第二张的 `INSERT OR IGNORE` 会被主键静默丢掉。
fn next_card_id(kind: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    format!(
        "card_{}_{}_{}",
        now_millis(),
        SEQ.fetch_add(1, Ordering::Relaxed),
        kind
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn fixture() -> Db {
        let path = std::env::temp_dir().join(format!(
            "lb-dashboard-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        Db::open(&path).expect("打开临时库失败")
    }

    #[test]
    fn 空库首次读取写入默认页签与默认卡片() {
        let db = fixture();
        let service = DashboardService::new(&db);
        let list = service.panel_list().unwrap();
        let tabs = list["tabs"].as_array().unwrap();
        assert_eq!(tabs.len(), BUILTIN_TABS.len());
        assert_eq!(tabs[0]["tabId"], "builtin_panel");
        assert_eq!(tabs[0]["route"], "panel");
        let cards = list["cardsByTab"]["builtin_panel"].as_array().unwrap();
        assert_eq!(cards.len(), DEFAULT_CARDS.len());
        assert_eq!(cards[0]["cardId"], "default_score");
        // 二次读取不重复写入
        let again = service.panel_list().unwrap();
        assert_eq!(again["cardsByTab"]["builtin_panel"].as_array().unwrap().len(), DEFAULT_CARDS.len());
    }

    #[test]
    fn 页签增删改与内置保护() {
        let db = fixture();
        let service = DashboardService::new(&db);
        service.ensure_defaults().unwrap();
        let tab_id = service.create_tab(" 我的页签 ").unwrap().unwrap();
        assert!(service.create_tab("").unwrap().is_none());
        assert!(service.create_tab(&"很长".repeat(11)).unwrap().is_none());
        assert!(service.rename_tab(&tab_id, "改名").unwrap());
        assert!(!service.delete_tab("builtin_panel").unwrap());
        assert!(service.delete_tab(&tab_id).unwrap());
        assert!(service.move_tab("builtin_panel", 2).unwrap());
        assert!(!service.move_tab("missing", 0).unwrap());
        assert!(service.set_tab_enabled("builtin_panel", false).unwrap());
        assert!(service.restore_tabs().unwrap());
        assert!(service.tab("builtin_panel").unwrap().unwrap().enabled);
    }

    #[test]
    fn 卡片添加判重与排序() {
        let db = fixture();
        let service = DashboardService::new(&db);
        service.ensure_defaults().unwrap();
        // 默认已有 SCORE，再加一张应被拒
        let (ok, reason) = service.add_card("builtin_panel", "SCORE", None, None, None, None).unwrap();
        assert!(!ok);
        assert!(reason.unwrap().contains("同样"));
        // 指标卡需要数据源
        let (ok, _) = service.add_card("builtin_panel", "METRIC", None, Some("m"), None, None).unwrap();
        assert!(!ok);
        let (ok, _) = service
            .add_card("builtin_panel", "METRIC", Some("plugin:x"), Some("STEP"), None, None)
            .unwrap();
        assert!(ok);
        // 同源同指标重复被拒
        let (ok, _) = service
            .add_card("builtin_panel", "METRIC", Some("plugin:x"), Some("STEP"), None, None)
            .unwrap();
        assert!(!ok);
        // 同源同指标、不同账号实例可以并存
        let (ok, _) = service
            .add_card("builtin_panel", "METRIC", Some("plugin:x"), Some("STEP"), Some("inst_1"), None)
            .unwrap();
        assert!(ok);
        // 内置规则页不能放卡
        let (ok, _) = service
            .add_card("builtin_rules", "METRIC", Some("plugin:x"), Some("STEP"), None, None)
            .unwrap();
        assert!(!ok);
        let cards = service.cards("builtin_panel").unwrap();
        let metric = cards.iter().find(|card| card.card_type == "METRIC").unwrap();
        assert!(service.set_card_enabled(&metric.card_id, false).unwrap());
        // 删除后顺序重写为 0..n-1
        assert!(service.delete_card("builtin_panel", &metric.card_id).unwrap());
        let cards = service.cards("builtin_panel").unwrap();
        assert!(cards.iter().enumerate().all(|(index, card)| card.order == index as i64));
    }

    #[test]
    fn 图表卡配置必须可渲染() {
        let db = fixture();
        let service = DashboardService::new(&db);
        service.ensure_defaults().unwrap();
        let (ok, _) = service
            .add_card("builtin_panel", "CHART", None, None, None, Some("{\"v\":3}"))
            .unwrap();
        assert!(!ok);
        let config = r#"{"v":3,"type":"LINE","timeWindow":30,"series":[{"source":"plugin:x","metric":"STEP"}]}"#;
        let (ok, reason) = service
            .add_card("builtin_panel", "CHART", None, None, None, Some(config))
            .unwrap();
        assert!(ok, "{reason:?}");
        let (ok, _) = service.add_card(
            "builtin_panel",
            "PLUGIN_WIDGET",
            None,
            None,
            None,
            Some(r#"{"pluginId":"p","widgetId":"w","size":"small"}"#),
        )
        .unwrap();
        assert!(ok);
        let (ok, _) = service.add_card(
            "builtin_panel",
            "PLUGIN_WIDGET",
            None,
            None,
            None,
            Some(r#"{"pluginId":"p","widgetId":"w"}"#),
        )
        .unwrap();
        assert!(!ok);
    }
}
