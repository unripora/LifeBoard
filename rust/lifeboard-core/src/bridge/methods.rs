//! 桥方法清单与注册（Phase 5）。
//!
//! [`BRIDGE_METHODS`] 共 95 项；其中 `workflow.*` 由 Rust 独占实现，
//! 其余与 Kotlin `BridgeContract.IMPLEMENTED` 逐项一致。
//! 已迁移的业务域注册真实处理器；其余显式返回 `NOT_MIGRATED`，避免外壳
//! 把「还没做」误当成「方法不存在」或「参数错误」。

use super::params;
use super::Dispatcher;
use crate::bridge::BridgeError;
use crate::services::dashboard::DashboardService;
use crate::services::AppServices;
use serde_json::{json, Value};

/// 全部业务桥方法（与 `BridgeContract.IMPLEMENTED` 一致）。
pub const BRIDGE_METHODS: [&str; 95] = [
    "app.info",
    "settings.get",
    "settings.set",
    "panel.list",
    "panel.tab.create",
    "panel.tab.rename",
    "panel.tab.delete",
    "panel.tab.move",
    "panel.tab.enabled",
    "panel.overview",
    "panel.metric.sources",
    "panel.card.add",
    "panel.card.delete",
    "panel.card.enabled",
    "panel.card.move",
    "panel.card.moveTab",
    "panel.card.config",
    "panel.card.rebind",
    "panel.tab.restore",
    "panel.task.get",
    "panel.task.save",
    "panel.task.delete",
    "panel.task.enabled",
    "panel.task.markDone",
    "panel.task.reevaluate",
    "panel.task.sources",
    "panel.rule.list",
    "panel.chart.data",
    "panel.chart.sources",
    "panel.widget.list",
    "panel.widget.tree",
    "plugin.action",
    "plugin.session.submit",
    "plugin.web.page",
    "plugin.web.config",
    "http.fetch",
    "plugin.proxy.status",
    "plugin.proxy.configure",
    "plugin.proxy.token",
    "plugin.proxy.audit",
    "plugin.proxy.allowlist",
    "plugin.proxy.allowlist.set",
    "plugin.list",
    "plugin.page",
    "plugin.install",
    "plugin.overwrite",
    "plugin.trust",
    "plugin.deletePending",
    "plugin.enabled",
    "plugin.uninstall",
    "plugin.clearData",
    "plugin.sync",
    "plugin.auth",
    "plugin.detail",
    "plugin.detail.raw",
    "plugin.detail.order.get",
    "plugin.detail.order.set",
    "plugin.header.list",
    "settings.collection",
    "settings.collection.set",
    "settings.capture",
    "settings.capture.set",
    "app.icon",
    "app.native.status",
    "app.native.open",
    "panel.sourceHealth.open",
    "log.page",
    "log.export",
    "log.clear",
    "app.tasks",
    "app.task.cancel",
    "rules.page",
    "rules.apps",
    "rules.toggle",
    "rules.delete",
    "rules.clearToday",
    "rules.permissions.refresh",
    "rules.edit",
    "rules.save",
    "rules.source.create",
    "trend.page",
    "metrics.page",
    "metrics.create",
    "remind.status",
    "remind.test",
    "notice.debug.page",
    "notice.raw.clear",
    "notice.match.test",
    "app.ipc.debug",
    "workflow.page",
    "workflow.get",
    "workflow.save",
    "workflow.delete",
    "workflow.enabled",
    "workflow.run",
];

/// 已迁移到 Rust Core 的方法（用于进度门禁与文档同步）。
pub const MIGRATED_METHODS: [&str; 95] = [
    "panel.list",
    "panel.tab.create",
    "panel.tab.rename",
    "panel.tab.delete",
    "panel.tab.move",
    "panel.tab.enabled",
    "panel.tab.restore",
    "panel.card.add",
    "panel.card.delete",
    "panel.card.enabled",
    "panel.card.move",
    "panel.card.moveTab",
    "panel.card.config",
    "panel.card.rebind",
    "panel.overview",
    "panel.metric.sources",
    "panel.chart.data",
    "panel.chart.sources",
    "panel.task.get",
    "panel.task.save",
    "panel.task.delete",
    "panel.task.enabled",
    "panel.task.markDone",
    "panel.task.reevaluate",
    "panel.task.sources",
    "panel.rule.list",
    "log.page",
    "log.export",
    "log.clear",
    "plugin.proxy.status",
    "plugin.proxy.configure",
    "plugin.proxy.token",
    "plugin.proxy.audit",
    "plugin.proxy.allowlist",
    "plugin.proxy.allowlist.set",
    "settings.get",
    "settings.set",
    "settings.collection",
    "settings.collection.set",
    "settings.capture",
    "settings.capture.set",
    "app.tasks",
    "app.task.cancel",
    "rules.page",
    "rules.apps",
    "rules.toggle",
    "rules.delete",
    "rules.clearToday",
    "rules.permissions.refresh",
    "rules.edit",
    "rules.save",
    "rules.source.create",
    "trend.page",
    "metrics.page",
    "metrics.create",
    "notice.debug.page",
    "notice.raw.clear",
    "notice.match.test",
    "remind.status",
    "remind.test",
    "app.icon",
    "app.native.status",
    "app.native.open",
    "panel.sourceHealth.open",
    "app.ipc.debug",
    "app.info",
    "plugin.action",
    "plugin.session.submit",
    "plugin.web.page",
    "plugin.web.config",
    "http.fetch",
    "plugin.list",
    "plugin.page",
    "plugin.install",
    "plugin.overwrite",
    "plugin.trust",
    "plugin.deletePending",
    "plugin.enabled",
    "plugin.uninstall",
    "plugin.clearData",
    "plugin.sync",
    "plugin.auth",
    "plugin.detail",
    "plugin.detail.raw",
    "plugin.detail.order.get",
    "plugin.detail.order.set",
    "plugin.header.list",
    "panel.widget.list",
    "panel.widget.tree",
    "workflow.page",
    "workflow.get",
    "workflow.save",
    "workflow.delete",
    "workflow.enabled",
    "workflow.run",
];

/// 注册全部方法。
pub fn register_all(dispatcher: &mut Dispatcher, services: Option<&AppServices>) {
    super::register_core_methods(dispatcher);
    // 资源卡不依赖业务服务，装配与否都注册
    crate::services::system_usage::register(dispatcher);
    // 宿主级入口不依赖业务服务：当前只确认参数并返回最小落点，
    // 真正的全屏 SurfaceHost 在 P0 后续实现，避免顶层卡片点击报「未知方法」。
    // 不加入 BRIDGE_METHODS，避免破坏与 Kotlin BridgeContract.IMPLEMENTED 的 88 项一致性。
    dispatcher.register("surface.enter", |params| {
        let plugin_id = params::string(params, "pluginId")?;
        Ok(json!({
            "accepted": true,
            "pluginId": plugin_id,
            "state": "ACCEPTED_SURFACE_PENDING",
        }))
    });

    // 先给全部业务方法挂「未迁移」兜底，再由已迁移域覆盖
    for method in BRIDGE_METHODS {
        let name = method.to_string();
        dispatcher.register(method, move |_| {
            Err(BridgeError::new(
                "NOT_MIGRATED",
                format!("{name} 尚未迁移到 Rust Core（Phase 5 进行中）"),
            ))
        });
    }

    if let Some(services) = services {
        register_dashboard(dispatcher, services);
        register_logs(dispatcher, services);
        register_proxy(dispatcher, services);
        register_settings(dispatcher, services);
        register_tasks(dispatcher, services);
        register_rules(dispatcher, services);
        register_trend(dispatcher, services);
        register_metrics(dispatcher, services);
        register_diagnostics(dispatcher, services);
        register_remind(dispatcher, services);
        register_app(dispatcher, services);
        register_plugins(dispatcher, services);
        register_plugin_runtime(dispatcher, services);
        register_skin_auth(dispatcher, services);
        register_surface_config(dispatcher, services);
        register_dataset_auth(dispatcher, services);
        register_workflow(dispatcher, services);
        register_backup(dispatcher, services);
        register_storage(dispatcher, services);
    }
}

/// Phase 3 T3.4：存储占用统计与按保留策略清理。
fn register_storage(dispatcher: &mut Dispatcher, services: &AppServices) {
    let stats_db = services.db_arc();
    dispatcher.register("storage.stats", move |params| {
        let data_root = params::optional_string(params, "dataRoot")
            .filter(|value| !value.trim().is_empty())
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| crate::services::storage::default_data_root(stats_db.as_ref()));
        let report = crate::services::storage::storage_stats(stats_db.as_ref(), &data_root)
            .map_err(|message| BridgeError::new("STORAGE_STATS_FAILED", message))?;
        serde_json::to_value(report)
            .map_err(|error| BridgeError::new("STORAGE_STATS_FAILED", error.to_string()))
    });

    let cleanup_db = services.db_arc();
    dispatcher.register("storage.cleanup", move |params| {
        let int_param = |key: &str, default: i64| {
            params
                .and_then(|value| value.get(key))
                .and_then(Value::as_i64)
                .unwrap_or(default)
        };
        let raw_days = int_param("rawRecordDays", 90);
        let query_days = int_param("metricQueryDays", 180);
        let dataset_days = int_param("datasetDays", 0);
        let report = crate::services::storage::cleanup_plugin_data(
            cleanup_db.as_ref(),
            raw_days,
            query_days,
            dataset_days,
        )
        .map_err(|message| BridgeError::new("STORAGE_CLEANUP_FAILED", message))?;
        serde_json::to_value(report)
            .map_err(|error| BridgeError::new("STORAGE_CLEANUP_FAILED", error.to_string()))
    });
}

/// Phase 4：数据库健康检查、VACUUM 与每日自动备份。
fn register_backup(dispatcher: &mut Dispatcher, services: &AppServices) {
    let health_db = services.db_arc();
    dispatcher.register("db.health", move |_| {
        let report = crate::services::backup::check_health(health_db.as_ref())
            .map_err(|message| BridgeError::new("DB_HEALTH_FAILED", message))?;
        serde_json::to_value(report)
            .map_err(|error| BridgeError::new("DB_HEALTH_FAILED", error.to_string()))
    });

    let vacuum_db = services.db_arc();
    dispatcher.register("db.vacuum", move |_| {
        let report = crate::services::backup::vacuum_db(vacuum_db.as_ref())
            .map_err(|message| BridgeError::new("DB_VACUUM_FAILED", message))?;
        serde_json::to_value(report)
            .map_err(|error| BridgeError::new("DB_VACUUM_FAILED", error.to_string()))
    });

    let daily_db = services.db_arc();
    let settings = services.settings_arc();
    dispatcher.register("backup.daily", move |params| {
        let data_root = params::string(params, "dataRoot")?;
        let device_id = params::optional_string(params, "deviceId").unwrap_or_default();
        let report = crate::services::backup::maybe_create_daily_backup(
            daily_db.as_ref(),
            std::path::Path::new(&data_root),
            &device_id,
            settings.as_deref(),
        )
        .map_err(|message| BridgeError::new("BACKUP_FAILED", message))?;
        match report {
            Some(report) => serde_json::to_value(report)
                .map_err(|error| BridgeError::new("BACKUP_FAILED", error.to_string())),
            None => Ok(Value::Null),
        }
    });
}

fn register_workflow(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::workflow::{dto::WorkflowJob, WorkflowService};

    let service = WorkflowService::from_services(services);

    let page = service.clone();
    dispatcher.register("workflow.page", move |_| Ok(page.page()));

    let get = service.clone();
    dispatcher.register("workflow.get", move |params| {
        Ok(get.get(params::int(params, "id")?))
    });

    let save = service.clone();
    dispatcher.register("workflow.save", move |params| {
        let value = params::object(params, "job")?.clone();
        let job: WorkflowJob = serde_json::from_value(value)
            .map_err(|error| params::invalid(format!("任务参数不合法：{error}")))?;
        Ok(save.save(job))
    });

    let delete = service.clone();
    dispatcher.register("workflow.delete", move |params| {
        Ok(json!(delete.delete(params::int(params, "id")?)))
    });

    let enabled = service.clone();
    dispatcher.register("workflow.enabled", move |params| {
        Ok(json!(enabled.set_enabled(
            params::int(params, "id")?,
            params::boolean(params, "enabled")?,
        )))
    });

    let run = service.clone();
    dispatcher.register("workflow.run", move |params| {
        Ok(run.run(params::int(params, "id")?))
    });

    // 平台扩展方法：Android 闹钟与 Worker 直接调用，不进 BRIDGE_METHODS 的 94 项清单。
    let schedule = service.clone();
    dispatcher.register("workflow.schedule", move |_| Ok(schedule.schedule()));

    let trigger = service;
    dispatcher.register("workflow.trigger", move |params| {
        let at_millis = params
            .and_then(|value| value.get("atMillis"))
            .and_then(Value::as_i64);
        Ok(trigger.trigger(
            params::int(params, "jobId")?,
            params::int(params, "triggerId")?,
            at_millis,
        ))
    });
}

fn register_plugins(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::plugin::PluginService;
    use crate::services::settings::SettingsService;

    let service = PluginService::from_services(services);

    let list = service.clone();
    dispatcher.register("plugin.list", move |_| Ok(list.list()));

    let page = service.clone();
    dispatcher.register("plugin.page", move |_| Ok(page.page()));

    let install = service.clone();
    dispatcher.register("plugin.install", move |_| Ok(install.install()));

    let overwrite = service.clone();
    dispatcher.register("plugin.overwrite", move |params| {
        let confirm = params::boolean(params, "confirm")?;
        let result = overwrite.overwrite(confirm);
        // 覆盖安装换掉了包内容：全部旧解析快照立即失效（快照有界，代价可接受）。
        if confirm && result {
            crate::services::plugin_page::invalidate_all();
        }
        Ok(json!(result))
    });

    let trust = service.clone();
    dispatcher.register("plugin.trust", move |params| {
        let archive_name = params::string(params, "archiveName")?;
        Ok(json!(trust.trust(&archive_name)))
    });

    let delete_pending = service.clone();
    dispatcher.register("plugin.deletePending", move |params| {
        let archive_name = params::string(params, "archiveName")?;
        Ok(json!(delete_pending.delete_pending(&archive_name)))
    });

    let enabled = service.clone();
    dispatcher.register("plugin.enabled", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let value = params::boolean(params, "enabled")?;
        let result = enabled.set_enabled(&plugin_id, value);
        // 停用即撤销信任：当前解析快照与皮肤会话必须立即结束。
        if !value {
            crate::services::plugin_page::invalidate_plugin(&plugin_id);
        }
        Ok(json!(result))
    });

    let uninstall = service.clone();
    dispatcher.register("plugin.uninstall", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let clear_data = params::boolean(params, "clearData")?;
        let result = uninstall.uninstall(&plugin_id, clear_data);
        if result {
            crate::services::plugin_page::invalidate_plugin(&plugin_id);
        }
        Ok(json!(result))
    });

    let clear_data = service.clone();
    dispatcher.register("plugin.clearData", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let result = clear_data.clear_data(&plugin_id);
        // 清数据后旧解析/会话都不能继续使用，等待下一次进入重新解析。
        crate::services::plugin_page::invalidate_plugin(&plugin_id);
        Ok(json!(result))
    });

    let sync = service.clone();
    dispatcher.register("plugin.sync", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        Ok(sync.sync(&plugin_id, &instance_id))
    });

    let auth = service.clone();
    dispatcher.register("plugin.auth", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        let intent = params::string(params, "intent")?;
        let values: std::collections::BTreeMap<String, String> = params
            .and_then(|value| value.get("values"))
            .and_then(Value::as_object)
            .map(|object| {
                object
                    .iter()
                    .map(|(key, value)| {
                        let text = value.as_str().unwrap_or_default().to_string();
                        (key.clone(), text)
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(auth.auth(&plugin_id, &instance_id, &intent, &values))
    });

    let detail = service.clone();
    dispatcher.register("plugin.detail", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        Ok(detail.detail(&plugin_id, &instance_id))
    });

    let detail_raw = service;
    dispatcher.register("plugin.detail.raw", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        let from = params::optional_string(params, "from");
        let to = params::string(params, "to")?;
        Ok(detail_raw.detail_raw(&plugin_id, &instance_id, from.as_deref(), &to))
    });

    let instance_host = services.plugin_host_arc();
    dispatcher.register("plugin.instance.list", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let list = instance_host
            .as_deref()
            .map(|host| host.instances(&plugin_id))
            .unwrap_or_default();
        Ok(json!({
            "instances": list.into_iter().map(|item| json!({
                "instanceId": item.instance_id,
                "label": item.label,
            })).collect::<Vec<_>>(),
        }))
    });

    let create_host = services.plugin_host_arc();
    dispatcher.register("plugin.instance.create", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let label = params::optional_string(params, "label").unwrap_or_default();
        let created = create_host
            .as_deref()
            .and_then(|host| host.create_instance(&plugin_id, &label));
        match created {
            Some(item) => Ok(json!({
                "instanceId": item.instance_id,
                "label": item.label,
            })),
            None => Err(BridgeError::new(
                "PLUGIN_INSTANCE_UNSUPPORTED",
                "当前宿主不支持多账号",
            )),
        }
    });

    let rename_host = services.plugin_host_arc();
    dispatcher.register("plugin.instance.rename", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::string(params, "instanceId")?;
        let label = params::string(params, "label")?;
        let ok = rename_host
            .as_deref()
            .map(|host| host.rename_instance(&plugin_id, &instance_id, &label))
            .unwrap_or(false);
        Ok(json!(ok))
    });

    let delete_host = services.plugin_host_arc();
    dispatcher.register("plugin.instance.delete", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::string(params, "instanceId")?;
        let ok = delete_host
            .as_deref()
            .map(|host| host.delete_instance(&plugin_id, &instance_id))
            .unwrap_or(false);
        Ok(json!(ok))
    });

    const MODE_PREFIX: &str = "plugin.webOrderMode.";
    const ORDER_PREFIX: &str = "plugin.webOrder.";

    let read_settings = services.settings_arc();
    dispatcher.register("plugin.detail.order.get", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        let key = scoped_plugin_key(&plugin_id, &instance_id);
        let service = SettingsService::new(read_settings.as_deref(), None, None);
        let mode = service
            .get(&format!("{MODE_PREFIX}{key}"))
            .unwrap_or_else(|| "default".to_string());
        let order: Vec<String> = service
            .get(&format!("{ORDER_PREFIX}{key}"))
            .map(|raw| {
                raw.split(',')
                    .map(str::trim)
                    .filter(|item| !item.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        Ok(json!({ "mode": mode, "order": order }))
    });

    let write_settings = services.settings_arc();
    dispatcher.register("plugin.detail.order.set", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        let key = scoped_plugin_key(&plugin_id, &instance_id);
        let mode = params::string(params, "mode")?;
        let service = SettingsService::new(write_settings.as_deref(), None, None);
        service
            .set(&format!("{MODE_PREFIX}{key}"), &mode)
            .map_err(internal)?;
        if let Some(order) = params::optional_string(params, "order") {
            service
                .set(&format!("{ORDER_PREFIX}{key}"), &order)
                .map_err(internal)?;
        }
        Ok(json!(true))
    });
}

/// 设置项里的插件路由键：默认实例沿用旧键，其它实例追加 `#实例`。
fn scoped_plugin_key(plugin_id: &str, instance_id: &str) -> String {
    if instance_id.is_empty() {
        plugin_id.to_string()
    } else {
        format!("{plugin_id}#{instance_id}")
    }
}

fn register_plugin_runtime(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::platform::plugin::{PluginScope, PluginWebRequest};
    use crate::services::plugin_header;
    use crate::services::plugin_runtime;

    let widgets = services.plugin_widgets_arc();
    let web = services.plugin_web_arc();
    let sessions = services.plugin_sessions_arc();

    let header_host = services.plugin_host_arc();
    let header_invoker = services.plugin_invoker_arc();
    dispatcher.register("plugin.header.list", move |params| {
        let ids = params
            .and_then(|value| value.get("pluginIds"))
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            });
        Ok(plugin_header::list(
            header_host.as_deref(),
            header_invoker.as_deref(),
            ids.as_deref(),
        ))
    });

    let action_widgets = widgets.clone();
    dispatcher.register("plugin.action", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        let action_id = params::string(params, "actionId")?;
        let value = params::optional_string(params, "value");
        let scope = PluginScope::new(plugin_id, instance_id);
        Ok(plugin_runtime::action(
            action_widgets.as_deref(),
            &scope,
            &action_id,
            value.as_deref(),
        ))
    });

    let session_widgets = widgets.clone();
    let session_sessions = sessions.clone();
    dispatcher.register("plugin.session.submit", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        let key = params::string(params, "key")?;
        let text = params::string(params, "text")?;
        let scope = PluginScope::new(plugin_id, instance_id);
        // 前端传的是节点的 `submitTo`，形如 `session:<key>`（两段）；
        // 插件 `sessionStart` 要的是第二段（`options.sessionKey`）。
        let session_key = key.strip_prefix("session:").unwrap_or(&key).to_string();
        // 兜底：详情页没出现过绑定（例如插件卡里的对话）时也要把会话起起来
        if let Some(sessions) = session_sessions.as_deref() {
            sessions.ensure(&scope, &session_key);
        }
        Ok(plugin_runtime::session_submit(
            session_widgets.as_deref(),
            &scope,
            &key,
            &text,
        ))
    });

    let page_web = web.clone();
    let page_settings = services.settings_arc();
    dispatcher.register("plugin.web.page", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        let purpose = crate::platform::plugin::PagePurpose::parse(
            params::optional_string(params, "purpose").as_deref(),
        );
        // 站点路由由插件定义，宿主只透传；长度上限防止异常负载撑爆 URL 拼接
        let route = params::optional_string(params, "route").unwrap_or_default();
        let route: String = route.chars().take(256).collect();
        let scope = crate::platform::plugin::PluginScope::new(plugin_id, instance_id);
        Ok(plugin_runtime::web_page_at(
            page_web.as_deref(),
            page_settings.as_deref(),
            &scope,
            purpose,
            plugin_runtime::SURFACE_BUDGET_MS,
            &route,
        ))
    });

    let config_web = web.clone();
    dispatcher.register("plugin.web.config", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        let scope = crate::platform::plugin::PluginScope::new(plugin_id, instance_id);
        Ok(plugin_runtime::web_config(config_web.as_deref(), &scope))
    });

    let fetch_web = web.clone();
    dispatcher.register("http.fetch", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        let url = params::string(params, "url")?;
        let headers = params
            .and_then(|value| value.get("headers"))
            .and_then(Value::as_object)
            .map(|object| {
                object
                    .iter()
                    .filter_map(|(key, value)| {
                        value.as_str().map(|text| (key.clone(), text.to_string()))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let timeout_ms = params
            .and_then(|value| value.get("timeoutMs"))
            .and_then(Value::as_i64);
        let request = PluginWebRequest {
            url,
            method: params::optional_string(params, "method").unwrap_or_else(|| "GET".to_string()),
            headers,
            body: params::optional_string(params, "body"),
            timeout_ms,
        };
        let scope = PluginScope::new(plugin_id, instance_id);
        Ok(plugin_runtime::http_fetch(
            fetch_web.as_deref(),
            &scope,
            &request,
        ))
    });

    let list_widgets = widgets.clone();
    dispatcher.register("panel.widget.list", move |_| {
        Ok(plugin_runtime::widget_list(list_widgets.as_deref()))
    });

    let tree_widgets = widgets;
    dispatcher.register("panel.widget.tree", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let instance_id = params::optional_string(params, "instanceId").unwrap_or_default();
        let widget_id = params::string(params, "widgetId")?;
        let scope = PluginScope::new(plugin_id, instance_id);
        Ok(plugin_runtime::widget_tree(
            tree_widgets.as_deref(),
            &scope,
            &widget_id,
        ))
    });
}

/// 沉浸页地址配置：读取、保存与手动测速。
///
/// 与 `surface.enter` / `surface.skin.*` 同类，属于宿主级扩展方法，
/// 不进 `BRIDGE_METHODS` 的 88 项清单（那 88 项要与 Kotlin 契约表一致）。
fn register_surface_config(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::plugin_page;
    use crate::services::surface_config;

    let get_settings = services.settings_arc();
    dispatcher.register("surface.config.get", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let config =
            surface_config::load(get_settings.as_deref(), &plugin_id).unwrap_or_default();
        Ok(json!({
            "pluginId": plugin_id,
            "urls": config.urls,
            "preferFastest": config.prefer_fastest,
            "backBehavior": config.back_behavior,
            "maxUrls": surface_config::MAX_URLS,
        }))
    });

    let set_settings = services.settings_arc();
    dispatcher.register("surface.config.set", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let urls = params
            .and_then(|value| value.get("urls"))
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let prefer_fastest = params
            .and_then(|value| value.get("preferFastest"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let back_behavior = params
            .and_then(|value| value.get("backBehavior"))
            .and_then(Value::as_str)
            .unwrap_or(surface_config::BACK_MINIMIZE);
        // 校验失败明确回错，前端把原因展示给用户；不静默丢掉坏地址
        let config = surface_config::save(
            set_settings.as_deref(),
            &plugin_id,
            &urls,
            prefer_fastest,
            back_behavior,
        )
        .map_err(|message| BridgeError::new("SURFACE_CONFIG_INVALID", message))?;
        // 地址变了，旧解析快照（含皮肤绑定）立即失效，下次进入重新解析
        plugin_page::invalidate_plugin(&plugin_id);
        Ok(json!({
            "pluginId": plugin_id,
            "urls": config.urls,
            "preferFastest": config.prefer_fastest,
            "backBehavior": config.back_behavior,
        }))
    });

    let probe_settings = services.settings_arc();
    dispatcher.register("surface.probe", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let Some(config) = surface_config::load(probe_settings.as_deref(), &plugin_id) else {
            return Ok(json!({
                "candidates": [],
                "pickedUrl": Value::Null,
                "note": "还没有配置地址",
            }));
        };
        if config.urls.is_empty() {
            return Ok(json!({
                "candidates": [],
                "pickedUrl": Value::Null,
                "note": "还没有配置地址",
            }));
        }
        let valid: Vec<String> = config
            .urls
            .iter()
            .filter(|url| plugin_page::validate_surface_url(url, &[]).is_some())
            .cloned()
            .collect();
        let candidates = surface_config::probe_urls(&valid);
        let picked = candidates
            .iter()
            .filter(|item| item.ok)
            .min_by_key(|item| item.ms)
            .map(|item| item.url.clone())
            .or_else(|| valid.first().cloned());
        Ok(json!({
            "candidates": candidates
                .iter()
                .map(|item| json!({ "url": item.url, "ok": item.ok, "ms": item.ms }))
                .collect::<Vec<_>>(),
            "pickedUrl": picked,
            "note": Value::Null,
        }))
    });
}

fn register_dataset_auth(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::plugins::dataset::{declaration_digest, DatasetGrantRecord, DatasetGrantRequest};
    use crate::plugins::dataset_store;

    // 宿主级扩展方法：与 `surface.skin.auth.*` 同类，不进 BRIDGE_METHODS 的 88 项清单。
    // 插件只能读到数据，授权只能由这两组方法在用户操作下写入/撤销。
    let list_host = services.plugin_host_arc();
    let list_db = services.db_arc();
    dispatcher.register("plugin.dataset.auth.list", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let summaries = list_host
            .as_deref()
            .map(|host| host.refresh())
            .unwrap_or_default();
        let summary = summaries.iter().find(|item| item.plugin_id == plugin_id);

        let provider_grants = dataset_store::grants_by_provider(&list_db, &plugin_id)
            .map_err(internal)?;
        let consumer_grants = dataset_store::grants_by_consumer(&list_db, &plugin_id)
            .map_err(internal)?;

        let provider_rows: Vec<Value> = summary
            .map(|item| item.datasets.clone())
            .unwrap_or_default()
            .into_iter()
            .map(|declaration| {
                let instances =
                    dataset_store::instances(&list_db, &plugin_id, &declaration.key)
                        .unwrap_or_default();
                let usage: Vec<Value> = instances
                    .iter()
                    .map(|instance| {
                        let info = dataset_store::info(
                            &list_db,
                            &plugin_id,
                            instance,
                            &declaration.key,
                        )
                        .ok()
                        .flatten();
                        json!({
                            "instanceId": instance,
                            "recordCount": info.as_ref().map(|item| item.record_count).unwrap_or(0),
                            "totalBytes": info.as_ref().map(|item| item.total_bytes).unwrap_or(0),
                        })
                    })
                    .collect();
                let grants: Vec<Value> = provider_grants
                    .iter()
                    .filter(|grant| {
                        grant.dataset_key == declaration.key
                            && grant.schema_version == declaration.schema
                    })
                    .map(|grant| {
                        json!({
                            "consumerPluginId": grant.consumer_plugin_id,
                            "consumerName": summaries
                                .iter()
                                .find(|item| item.plugin_id == grant.consumer_plugin_id)
                                .map(|item| item.display_name.clone()),
                            "providerInstanceId": grant.provider_instance_id,
                            "grantedAt": grant.granted_at,
                        })
                    })
                    .collect();
                json!({
                    "key": declaration.key,
                    "schema": declaration.schema,
                    "displayName": declaration.display_name,
                    "instances": instances,
                    "usage": usage,
                    "grants": grants,
                })
            })
            .collect();

        let consumer_rows: Vec<Value> = summary
            .map(|item| item.consumes.clone())
            .unwrap_or_default()
            .into_iter()
            .map(|consumption| {
                let provider = summaries
                    .iter()
                    .find(|item| item.plugin_id == consumption.provider);
                let declaration = provider.and_then(|item| {
                    item.datasets
                        .iter()
                        .find(|dataset| dataset.key == consumption.key)
                });
                let instances =
                    dataset_store::instances(&list_db, &consumption.provider, &consumption.key)
                        .unwrap_or_default();
                let usage: Vec<Value> = instances
                    .iter()
                    .map(|instance| {
                        let info = dataset_store::info(
                            &list_db,
                            &consumption.provider,
                            instance,
                            &consumption.key,
                        )
                        .ok()
                        .flatten();
                        json!({
                            "instanceId": instance,
                            "recordCount": info.as_ref().map(|item| item.record_count).unwrap_or(0),
                            "totalBytes": info.as_ref().map(|item| item.total_bytes).unwrap_or(0),
                        })
                    })
                    .collect();
                let grants: Vec<Value> = consumer_grants
                    .iter()
                    .filter(|grant| {
                        grant.provider_plugin_id == consumption.provider
                            && grant.dataset_key == consumption.key
                            && grant.schema_version == consumption.schema
                    })
                    .map(|grant| {
                        json!({
                            "providerInstanceId": grant.provider_instance_id,
                            "grantedAt": grant.granted_at,
                        })
                    })
                    .collect();
                json!({
                    "providerPluginId": consumption.provider,
                    "providerName": provider.map(|item| item.display_name.clone()),
                    "datasetKey": consumption.key,
                    "schemaVersion": consumption.schema,
                    "displayName": declaration.and_then(|item| item.display_name.clone()),
                    "declarationSchema": declaration.map(|item| item.schema),
                    "instances": instances,
                    "usage": usage,
                    "grants": grants,
                })
            })
            .collect();

        Ok(json!({
            "pluginId": plugin_id,
            "provider": provider_rows,
            "consumer": consumer_rows,
        }))
    });

    let grant_host = services.plugin_host_arc();
    let grant_db = services.db_arc();
    dispatcher.register("plugin.dataset.auth.grant", move |params| {
        let consumer_plugin_id = params::string(params, "consumerPluginId")?;
        let provider_plugin_id = params::string(params, "providerPluginId")?;
        let provider_instance_id = params::optional_string(params, "providerInstanceId")
            .unwrap_or_default();
        let dataset_key = params::string(params, "datasetKey")?;
        let schema_version = params::int(params, "schemaVersion")?;

        let host = grant_host
            .as_deref()
            .ok_or_else(|| BridgeError::new("DATASET_UNAVAILABLE", "当前宿主未装配插件能力"))?;
        let summaries = host.refresh();
        let provider = summaries
            .iter()
            .find(|item| item.plugin_id == provider_plugin_id)
            .ok_or_else(|| BridgeError::new("DATASET_PROVIDER_MISSING", "数据提供方未安装"))?;
        let declaration = provider
            .datasets
            .iter()
            .find(|item| item.key == dataset_key)
            .ok_or_else(|| BridgeError::new("DATASET_NOT_DECLARED", "提供方没有声明该数据集"))?;
        if declaration.schema != schema_version {
            return Err(BridgeError::new(
                "DATASET_SCHEMA_MISMATCH",
                "数据集 schema 与提供方声明不一致",
            ));
        }
        let consumer = summaries
            .iter()
            .find(|item| item.plugin_id == consumer_plugin_id)
            .ok_or_else(|| BridgeError::new("DATASET_CONSUMER_MISSING", "数据使用方未安装"))?;
        let consumption = consumer
            .consumes
            .iter()
            .find(|item| item.provider == provider_plugin_id && item.key == dataset_key)
            .ok_or_else(|| {
                BridgeError::new("DATASET_NOT_CONSUMED", "使用方没有声明读取该数据集")
            })?;
        if consumption.schema != schema_version {
            return Err(BridgeError::new(
                "DATASET_SCHEMA_MISMATCH",
                "数据集 schema 与使用方声明不一致",
            ));
        }
        let instances = dataset_store::instances(&grant_db, &provider_plugin_id, &dataset_key)
            .map_err(internal)?;
        if !instances.iter().any(|item| item == &provider_instance_id) {
            return Err(BridgeError::new(
                "DATASET_INSTANCE_MISSING",
                "该账号实例还没有发布数据",
            ));
        }

        let digest = declaration_digest(
            &provider_plugin_id,
            &declaration.key,
            declaration.schema,
            declaration.display_name.as_deref(),
        );
        let record = DatasetGrantRecord {
            consumer_plugin_id: consumer_plugin_id.clone(),
            provider_plugin_id: provider_plugin_id.clone(),
            provider_instance_id: provider_instance_id.clone(),
            dataset_key: dataset_key.clone(),
            schema_version,
            declaration_digest: digest.clone(),
            granted_at: 0,
        };
        dataset_store::grant(&grant_db, &record).map_err(internal)?;
        Ok(json!({
            "consumerPluginId": consumer_plugin_id,
            "providerPluginId": provider_plugin_id,
            "providerInstanceId": provider_instance_id,
            "datasetKey": dataset_key,
            "schemaVersion": schema_version,
            "declarationDigest": digest,
        }))
    });

    let revoke_db = services.db_arc();
    dispatcher.register("plugin.dataset.auth.revoke", move |params| {
        let request = DatasetGrantRequest {
            consumer_plugin_id: params::string(params, "consumerPluginId")?,
            provider_plugin_id: params::string(params, "providerPluginId")?,
            provider_instance_id: params::optional_string(params, "providerInstanceId")
                .unwrap_or_default(),
            dataset_key: params::string(params, "datasetKey")?,
            schema_version: params::int(params, "schemaVersion")?,
        };
        let revoked = dataset_store::revoke(&revoke_db, &request).map_err(internal)?;
        Ok(json!({ "revoked": revoked }))
    });

    let revoke_all_db = services.db_arc();
    dispatcher.register("plugin.dataset.auth.revokeAll", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let as_consumer =
            dataset_store::revoke_by_consumer(&revoke_all_db, &plugin_id).map_err(internal)?;
        let as_provider =
            dataset_store::revoke_by_provider(&revoke_all_db, &plugin_id).map_err(internal)?;
        Ok(json!({ "asConsumer": as_consumer, "asProvider": as_provider }))
    });

    // 只清空指定 provider 的单个数据集，不影响其他数据集或其他插件
    let clear_db = services.db_arc();
    dispatcher.register("plugin.dataset.clear", move |params| {
        let provider_plugin_id = params::string(params, "providerPluginId")?;
        let dataset_key = params::string(params, "datasetKey")?;
        let cleared = dataset_store::clear(&clear_db, &provider_plugin_id, &dataset_key)
            .map_err(internal)?;
        Ok(json!({ "cleared": cleared }))
    });
}

fn register_skin_auth(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::plugin_page;
    use crate::services::plugin_skin_auth;

    // 与 `surface.enter` 同类：宿主级扩展方法，不进 BRIDGE_METHODS 的 88 项清单。
    let status_settings = services.settings_arc();
    dispatcher.register("surface.skin.auth.status", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let requested = params::optional_string(params, "resolutionId");
        let resolution = requested.as_deref().and_then(plugin_page::get);
        Ok(plugin_skin_auth::status(
            status_settings.as_deref(),
            &plugin_id,
            resolution.as_ref(),
            requested.is_some(),
        ))
    });

    let list_settings = services.settings_arc();
    dispatcher.register("surface.skin.auth.list", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        Ok(plugin_skin_auth::list(list_settings.as_deref(), &plugin_id))
    });

    let grant_settings = services.settings_arc();
    let grant_host = services.plugin_host_arc();
    dispatcher.register("surface.skin.auth.grant", move |params| {
        let resolution_id = params::string(params, "resolutionId")?;
        let Some(resolution) = plugin_page::get(&resolution_id) else {
            return Err(BridgeError::new(
                "SKIN_STALE",
                "页面解析已失效，请重新进入",
            ));
        };
        // 信任以宿主本次扫描为准；包内容/声明摘要的一致性由 set 再校验一次。
        let trusted = grant_host
            .as_deref()
            .map(|host| {
                host.refresh()
                    .iter()
                    .any(|item| item.plugin_id == resolution.plugin_id && item.trusted)
            })
            .unwrap_or(false);
        plugin_skin_auth::grant(grant_settings.as_deref(), trusted, &resolution)
    });

    let revoke_settings = services.settings_arc();
    dispatcher.register("surface.skin.auth.revoke", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let origin = params::optional_string(params, "origin");
        let result =
            plugin_skin_auth::revoke(revoke_settings.as_deref(), &plugin_id, origin.as_deref())?;
        // 撤销后旧快照不能再激活注入；下一次进入重新解析并重新确认。
        plugin_page::invalidate_plugin(&plugin_id);
        Ok(result)
    });

    // `surface.skin.plan`：平台壳在自行注册 document-start 脚本前的一次只读校验
    // （Android M4）。核心拥有解析快照与授权记录，壳层拥有 WebView，二者在这里汇合。
    // 只返回已校验的元数据，不返回皮肤源码——源码由平台读包，避免核心承担包读取。
    let plan_settings = services.settings_arc();
    let plan_host = services.plugin_host_arc();
    dispatcher.register("surface.skin.plan", move |params| {
        let resolution_id = params::string(params, "resolutionId")?;
        let Some(resolution) = plugin_page::get(&resolution_id) else {
            return Ok(inactive("页面解析已失效，请重新进入"));
        };
        let Some(digest) = resolution.skin_declaration_digest.clone() else {
            return Ok(inactive("该页面没有皮肤声明"));
        };
        let Some(host) = plan_host.as_deref() else {
            return Ok(inactive("插件能力未装配"));
        };
        // 信任与包摘要都以宿主本次扫描为准：覆盖安装后旧快照不能继续注入。
        let summaries = host.refresh();
        let Some(summary) = summaries
            .iter()
            .find(|item| item.plugin_id == resolution.plugin_id && item.trusted)
        else {
            return Ok(inactive("插件已不再受信任"));
        };
        if let Some(fingerprint) = resolution.package_fingerprint.as_deref() {
            if !summary
                .signature_hashes
                .iter()
                .any(|item| item.eq_ignore_ascii_case(fingerprint))
            {
                return Ok(inactive("插件包已变化，请重新进入"));
            }
        }
        if !plugin_skin_auth::matches(plan_settings.as_deref(), &resolution) {
            return Ok(inactive("未授权在该站点运行皮肤"));
        }
        Ok(json!({
            "state": "ready",
            "safeToNavigate": true,
            "resolutionId": resolution.resolution_id,
            "pluginId": resolution.plugin_id,
            "origin": resolution.origin,
            "skinDeclarationDigest": digest,
            "packageFingerprint": resolution.package_fingerprint,
        }))
    });
}

/// 平台壳可安全导航的 inactive 结果（与桌面 `surface.skin.set` 的失败形态一致）。
fn inactive(reason: &str) -> Value {
    json!({ "state": "inactive", "safeToNavigate": true, "reason": reason })
}

fn register_trend(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::trend::TrendService;

    let db = services.db_arc();
    dispatcher.register("trend.page", move |params| {
        let range = params::optional_string(params, "range").unwrap_or_else(|| "WEEK".to_string());
        TrendService::new(db.as_ref()).page(&range).map_err(internal)
    });
}

fn register_metrics(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::metric::MetricService;

    let page_db = services.db_arc();
    dispatcher.register("metrics.page", move |_| {
        MetricService::new(page_db.as_ref()).page().map_err(internal)
    });

    let create_db = services.db_arc();
    dispatcher.register("metrics.create", move |params| {
        let name = params::string(params, "name")?;
        let bucket =
            params::optional_string(params, "bucket").unwrap_or_else(|| "COUNT".to_string());
        let created = MetricService::new(create_db.as_ref())
            .create(&name, &bucket)
            .map_err(internal)?;
        Ok(json!(created))
    });
}

fn register_diagnostics(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::diagnostics::DiagnosticsService;

    let page_db = services.db_arc();
    dispatcher.register("notice.debug.page", move |params| {
        let limit = params
            .and_then(|value| value.get("limit"))
            .and_then(Value::as_i64);
        DiagnosticsService::new(page_db.as_ref())
            .notice_page(limit)
            .map_err(internal)
    });

    let clear_db = services.db_arc();
    dispatcher.register("notice.raw.clear", move |_| {
        let cleared = DiagnosticsService::new(clear_db.as_ref())
            .notice_clear_raws()
            .map_err(internal)?;
        Ok(json!(cleared))
    });

    let match_db = services.db_arc();
    dispatcher.register("notice.match.test", move |params| {
        let package_name = params::string(params, "packageName")?;
        let content = params::optional_string(params, "content").unwrap_or_default();
        DiagnosticsService::new(match_db.as_ref())
            .notice_match_test(&package_name, &content)
            .map_err(internal)
    });

    let ipc_db = services.db_arc();
    dispatcher.register("app.ipc.debug", move |_| {
        Ok(DiagnosticsService::new(ipc_db.as_ref()).ipc_debug())
    });
}

fn register_remind(dispatcher: &mut Dispatcher, _services: &AppServices) {
    use crate::services::remind;

    dispatcher.register("remind.status", |_| Ok(remind::status()));
    // Kotlin 侧 action 为必填参数，这里保留同样的参数校验
    dispatcher.register("remind.test", |params| {
        let _ = params::string(params, "action")?;
        Ok(remind::test())
    });
}

fn register_app(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::app;

    let info = services.app_info().clone();
    dispatcher.register("app.info", move |_| Ok(info.to_json()));
    dispatcher.register("app.icon", |_| Ok(app::icon()));
    dispatcher.register("app.native.status", |_| Ok(app::native_status()));
    dispatcher.register("app.native.open", |params| {
        let key = params::string(params, "key")?;
        Ok(json!(app::native_open(&key)))
    });
    dispatcher.register("panel.sourceHealth.open", |params| {
        let action_key = params::string(params, "actionKey")?;
        Ok(json!(app::source_health_open(&action_key)))
    });
}

fn register_settings(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::settings::SettingsService;

    let settings = services.settings_arc();
    let collection = services.collection_arc();
    let capture = services.capture_arc();

    let get_settings = settings.clone();
    dispatcher.register("settings.get", move |params| {
        let key = params::string(params, "key")?;
        let value = SettingsService::new(get_settings.as_deref(), None, None).get(&key);
        Ok(match value {
            Some(value) => json!(value),
            None => Value::Null,
        })
    });

    let set_settings = settings;
    dispatcher.register("settings.set", move |params| {
        let key = params::string(params, "key")?;
        let value = params::string(params, "value")?;
        SettingsService::new(set_settings.as_deref(), None, None)
            .set(&key, &value)
            .map_err(internal)?;
        Ok(Value::Null)
    });

    let collection_read = collection.clone();
    dispatcher.register("settings.collection", move |_| {
        Ok(SettingsService::new(None, collection_read.as_deref(), None).collection_settings())
    });

    let collection_write = collection;
    dispatcher.register("settings.collection.set", move |params| {
        let interval = params::string(params, "interval")?;
        Ok(json!(
            SettingsService::new(None, collection_write.as_deref(), None)
                .set_collection_interval(&interval)
        ))
    });

    let capture_read = capture.clone();
    dispatcher.register("settings.capture", move |_| {
        Ok(SettingsService::new(None, None, capture_read.as_deref()).capture_settings())
    });

    let capture_write = capture;
    dispatcher.register("settings.capture.set", move |params| {
        let value = params::boolean(params, "pauseOnScreenOff")?;
        Ok(json!(
            SettingsService::new(None, None, capture_write.as_deref())
                .set_pause_on_screen_off(value)
        ))
    });
}

/// 代理未装配时的状态默认值，与 Kotlin `PluginProxyStatusDto.unavailable()` 一致。
fn proxy_unavailable() -> Value {
    json!({
        "available": false,
        "enabled": false,
        "running": false,
        "host": crate::proxy::DEFAULT_HOST,
        "port": 0,
        "actualPort": 0,
        "baseUrl": null,
        "remote": false,
        "remoteConfirmed": false,
        "requiresConfirmation": false,
        "ipAllowlist": [],
        "message": "插件代理未装配",
    })
}

fn register_proxy(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::proxy::{types::ProxyConfigureRequest, AllowlistInfo};

    let proxy = services.proxy_arc();

    let status_proxy = proxy.clone();
    dispatcher.register("plugin.proxy.status", move |_| {
        Ok(match status_proxy.as_deref() {
            Some(service) => json!(service.status()),
            None => proxy_unavailable(),
        })
    });

    let configure_proxy = proxy.clone();
    dispatcher.register("plugin.proxy.configure", move |params| {
        let Some(service) = configure_proxy.as_deref() else {
            return Ok(proxy_unavailable());
        };
        let raw = params.ok_or_else(|| params::invalid("缺少参数"))?;
        let request: ProxyConfigureRequest = serde_json::from_value(raw.clone())
            .map_err(|error| params::invalid(format!("参数不合法：{error}")))?;
        Ok(json!(service.configure(request)))
    });

    let token_proxy = proxy.clone();
    dispatcher.register("plugin.proxy.token", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let rotate = params
            .and_then(|value| value.get("rotate"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let token = match token_proxy.as_deref() {
            Some(service) => service.token(&plugin_id, rotate),
            None => String::new(),
        };
        Ok(json!({ "pluginId": plugin_id, "token": token }))
    });

    let audit_proxy = proxy.clone();
    dispatcher.register("plugin.proxy.audit", move |params| {
        let limit = params
            .and_then(|value| value.get("limit"))
            .and_then(Value::as_i64)
            .unwrap_or(100)
            .max(0) as usize;
        let records = match audit_proxy.as_deref() {
            Some(service) => service.audits(limit),
            None => Vec::new(),
        };
        Ok(json!(records))
    });

    let allowlist_proxy = proxy.clone();
    dispatcher.register("plugin.proxy.allowlist", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let info = match allowlist_proxy.as_deref() {
            Some(service) => service.allowlist(&plugin_id),
            None => AllowlistInfo {
                plugin_id: plugin_id.clone(),
                manifest: Vec::new(),
                override_entries: None,
                effective: Vec::new(),
                overridden: false,
            },
        };
        Ok(json!(info))
    });

    let allowlist_set_proxy = proxy;
    dispatcher.register("plugin.proxy.allowlist.set", move |params| {
        let plugin_id = params::string(params, "pluginId")?;
        let reset = params
            .and_then(|value| value.get("reset"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let entries: Vec<String> = params
            .and_then(|value| value.get("entries"))
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let Some(service) = allowlist_set_proxy.as_deref() else {
            return Ok(json!(AllowlistInfo {
                plugin_id,
                manifest: Vec::new(),
                override_entries: None,
                effective: Vec::new(),
                overridden: false,
            }));
        };
        service
            .set_allowlist(&plugin_id, &entries, reset)
            .map(|info| json!(info))
            .map_err(params::invalid)
    });
}

fn register_logs(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::log::LogService;

    let page_db = services.db_arc();
    dispatcher.register("log.page", move |params| {
        let level = params::optional_string(params, "level");
        let query = params::optional_string(params, "query");
        let limit = params::int(params, "limit")?;
        let offset = params::int(params, "offset")?;
        LogService::new(page_db.as_ref())
            .page(level.as_deref(), query.as_deref(), limit, offset)
            .map_err(internal)
    });

    let export_db = services.db_arc();
    dispatcher.register("log.export", move |params| {
        let level = params::optional_string(params, "level");
        let query = params::optional_string(params, "query");
        Ok(LogService::new(export_db.as_ref()).export(level.as_deref(), query.as_deref()))
    });

    let clear_db = services.db_arc();
    dispatcher.register("log.clear", move |_| {
        LogService::new(clear_db.as_ref()).clear().map_err(internal)
    });
}

fn register_dashboard(dispatcher: &mut Dispatcher, services: &AppServices) {
    let db = services.db_arc();

    let list_db = db.clone();
    dispatcher.register("panel.list", move |_| {
        DashboardService::new(list_db.as_ref())
            .panel_list()
            .map_err(internal)
    });

    let create_db = db.clone();
    dispatcher.register("panel.tab.create", move |params| {
        let name = params::string(params, "name")?;
        let tab_id = DashboardService::new(create_db.as_ref())
            .create_tab(&name)
            .map_err(internal)?
            .ok_or_else(|| params::invalid("页签名不能为空且不超过 20 个字符"))?;
        Ok(json!({ "tabId": tab_id }))
    });

    let rename_db = db.clone();
    dispatcher.register("panel.tab.rename", move |params| {
        let tab_id = params::string(params, "tabId")?;
        let name = params::string(params, "name")?;
        DashboardService::new(rename_db.as_ref())
            .rename_tab(&tab_id, &name)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let delete_db = db.clone();
    dispatcher.register("panel.tab.delete", move |params| {
        let tab_id = params::string(params, "tabId")?;
        DashboardService::new(delete_db.as_ref())
            .delete_tab(&tab_id)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let move_db = db.clone();
    dispatcher.register("panel.tab.move", move |params| {
        let tab_id = params::string(params, "tabId")?;
        let to = params::int(params, "to")?;
        DashboardService::new(move_db.as_ref())
            .move_tab(&tab_id, to)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let enabled_db = db.clone();
    dispatcher.register("panel.tab.enabled", move |params| {
        let tab_id = params::string(params, "tabId")?;
        let enabled = params::boolean(params, "enabled")?;
        DashboardService::new(enabled_db.as_ref())
            .set_tab_enabled(&tab_id, enabled)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let restore_db = db.clone();
    dispatcher.register("panel.tab.restore", move |_| {
        DashboardService::new(restore_db.as_ref())
            .restore_tabs()
            .map(|value| json!(value))
            .map_err(internal)
    });

    let add_db = db.clone();
    dispatcher.register("panel.card.add", move |params| {
        let tab_id = params::string(params, "tabId")?;
        let card_type = params::string(params, "type")?;
        let source_key = params::optional_string(params, "sourceKey");
        let metric_key = params::optional_string(params, "metricKey");
        let instance_id = params::optional_string(params, "instanceId");
        let config_json = params::optional_string(params, "configJson");
        let (ok, message) = DashboardService::new(add_db.as_ref())
            .add_card(
                &tab_id,
                &card_type,
                source_key.as_deref(),
                metric_key.as_deref(),
                instance_id.as_deref(),
                config_json.as_deref(),
            )
            .map_err(internal)?;
        Ok(json!({ "ok": ok, "message": message }))
    });

    let card_delete_db = db.clone();
    dispatcher.register("panel.card.delete", move |params| {
        let tab_id = params::string(params, "tabId")?;
        let card_id = params::string(params, "cardId")?;
        DashboardService::new(card_delete_db.as_ref())
            .delete_card(&tab_id, &card_id)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let card_enabled_db = db.clone();
    dispatcher.register("panel.card.enabled", move |params| {
        let card_id = params::string(params, "cardId")?;
        let enabled = params::boolean(params, "enabled")?;
        DashboardService::new(card_enabled_db.as_ref())
            .set_card_enabled(&card_id, enabled)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let card_move_db = db.clone();
    dispatcher.register("panel.card.move", move |params| {
        let tab_id = params::string(params, "tabId")?;
        let card_id = params::string(params, "cardId")?;
        let to = params::int(params, "to")?;
        DashboardService::new(card_move_db.as_ref())
            .move_card(&tab_id, &card_id, to)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let card_move_tab_db = db.clone();
    dispatcher.register("panel.card.moveTab", move |params| {
        let card_id = params::string(params, "cardId")?;
        let from = params::string(params, "fromTabId")?;
        let to = params::string(params, "toTabId")?;
        DashboardService::new(card_move_tab_db.as_ref())
            .move_card_to_tab(&card_id, &from, &to)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let card_config_db = db.clone();
    dispatcher.register("panel.card.config", move |params| {
        let tab_id = params::string(params, "tabId")?;
        let card_id = params::string(params, "cardId")?;
        let config_json = params::string(params, "configJson")?;
        DashboardService::new(card_config_db.as_ref())
            .update_card_config(&tab_id, &card_id, &config_json)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let rebind_db = db.clone();
    dispatcher.register("panel.card.rebind", move |params| {
        let tab_id = params::string(params, "tabId")?;
        let card_id = params::string(params, "cardId")?;
        let source_key = params::string(params, "sourceKey")?;
        let metric_key = params::optional_string(params, "metricKey");
        let instance_id = params::optional_string(params, "instanceId");
        DashboardService::new(rebind_db.as_ref())
            .rebind_metric_card(
                &tab_id,
                &card_id,
                &source_key,
                metric_key.as_deref(),
                instance_id.as_deref(),
            )
            .map(|value| json!(value))
            .map_err(internal)
    });

    // 面板总览与图表读数都由 `chart` 服务计算。
    let overview_db = db.clone();
    dispatcher.register("panel.overview", move |params| {
        let tab_id = params::optional_string(params, "tabId")
            .unwrap_or_else(|| "builtin_panel".to_string());
        crate::services::chart::overview(overview_db.as_ref(), &tab_id).map_err(internal)
    });
    let metric_sources_db = db.clone();
    dispatcher.register("panel.metric.sources", move |_| {
        crate::services::chart::metric_sources(metric_sources_db.as_ref()).map_err(internal)
    });
    let chart_data_db = db.clone();
    dispatcher.register("panel.chart.data", move |params| {
        let tab_id = params::string(params, "tabId")?;
        crate::services::chart::data(chart_data_db.as_ref(), &tab_id).map_err(internal)
    });
    let chart_sources_db = db.clone();
    dispatcher.register("panel.chart.sources", move |_| {
        crate::services::chart::sources(chart_sources_db.as_ref()).map_err(internal)
    });
}

fn register_tasks(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::task::TaskService;

    dispatcher.register("app.tasks", |_| {
        Ok(crate::services::background::snapshot())
    });

    // 取消一个后台任务：只置标志，由任务在下一个检查点退出
    dispatcher.register("app.task.cancel", |params| {
        let task_id = params::int(params, "taskId")?;
        Ok(json!({ "ok": crate::services::background::global().cancel(task_id) }))
    });

    // 宿主驱动任务的写接口：Android 的 Kotlin 驱动经这条桥登记/上报/结束任务。
    // 不加入 BRIDGE_METHODS，避免破坏与 Kotlin BridgeContract 的 88 项一致性。
    dispatcher.register("app.task.start", |params| {
        let title = params::string(params, "title")?;
        let detail = params::optional_string(params, "detail").unwrap_or_default();
        // 插件任务带上 pluginId：端侧驱动（Android）不在 Rust 任务登记表里，
        // 生命周期操作只能靠 owner 判断「这个插件还在跑任务」。
        let owner = params::optional_string(params, "pluginId");
        let handle = crate::services::background::global()
            .start_with_owner(owner.as_deref(), &title, &detail);
        Ok(json!({ "taskId": handle.id }))
    });
    dispatcher.register("app.task.progress", |params| {
        let task_id = params::int(params, "taskId")?;
        let detail = params::string(params, "detail")?;
        crate::services::background::global().progress(task_id, &detail);
        Ok(json!({ "ok": true }))
    });
    dispatcher.register("app.task.finish", |params| {
        let task_id = params::int(params, "taskId")?;
        let detail = params::optional_string(params, "detail");
        let error = params::optional_string(params, "error");
        crate::services::background::global().finish(task_id, detail.as_deref(), error);
        Ok(json!({ "ok": true }))
    });
    dispatcher.register("app.task.cancelled", |params| {
        let task_id = params::int(params, "taskId")?;
        Ok(json!({ "cancelled": crate::services::background::global().cancelled(task_id) }))
    });

    let get_db = services.db_arc();
    dispatcher.register("panel.task.get", move |params| {
        let task_id = params::int(params, "taskId")?;
        TaskService::new(get_db.as_ref())
            .get(task_id)
            .map_err(internal)?
            .ok_or_else(|| params::invalid("任务不存在"))
    });

    let save_db = services.db_arc();
    dispatcher.register("panel.task.save", move |params| {
        let task = params
            .and_then(|value| value.get("task"))
            .ok_or_else(|| params::invalid("缺少参数 task"))?;
        let task_id = TaskService::new(save_db.as_ref())
            .save(task)
            .map_err(params::invalid)?;
        Ok(json!({ "taskId": task_id }))
    });

    let delete_db = services.db_arc();
    dispatcher.register("panel.task.delete", move |params| {
        let task_id = params::int(params, "taskId")?;
        TaskService::new(delete_db.as_ref())
            .delete(task_id)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let enabled_db = services.db_arc();
    dispatcher.register("panel.task.enabled", move |params| {
        let task_id = params::int(params, "taskId")?;
        let enabled = params::boolean(params, "enabled")?;
        TaskService::new(enabled_db.as_ref())
            .set_enabled(task_id, enabled)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let mark_db = services.db_arc();
    dispatcher.register("panel.task.markDone", move |params| {
        let task_id = params::int(params, "taskId")?;
        TaskService::new(mark_db.as_ref())
            .mark_done(task_id)
            .map_err(internal)
    });

    let evaluate_db = services.db_arc();
    dispatcher.register("panel.task.reevaluate", move |_| {
        let count = TaskService::new(evaluate_db.as_ref())
            .reevaluate()
            .map_err(internal)?;
        Ok(json!({ "count": count }))
    });

    let sources_db = services.db_arc();
    dispatcher.register("panel.task.sources", move |_| {
        TaskService::new(sources_db.as_ref())
            .sources()
            .map_err(internal)
    });

    let groups_db = services.db_arc();
    dispatcher.register("panel.rule.list", move |_| {
        TaskService::new(groups_db.as_ref())
            .rule_groups()
            .map_err(internal)
    });
}

fn register_rules(dispatcher: &mut Dispatcher, services: &AppServices) {
    use crate::services::rule::RuleService;

    let page_db = services.db_arc();
    dispatcher.register("rules.page", move |_| {
        RuleService::new(page_db.as_ref()).page().map_err(internal)
    });

    dispatcher.register("rules.apps", |_| Ok(json!([])));
    dispatcher.register("rules.clearToday", |_| Ok(json!(false)));
    dispatcher.register("rules.permissions.refresh", |_| {
        Ok(json!({
            "listenerEnabled": false,
            "captureEnabled": false,
            "channelReady": false,
        }))
    });

    let toggle_db = services.db_arc();
    dispatcher.register("rules.toggle", move |params| {
        let id = params::int(params, "id")?;
        let enabled = params::boolean(params, "enabled")?;
        RuleService::new(toggle_db.as_ref())
            .set_enabled(id, enabled)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let delete_db = services.db_arc();
    dispatcher.register("rules.delete", move |params| {
        let id = params::int(params, "id")?;
        RuleService::new(delete_db.as_ref())
            .delete(id)
            .map(|value| json!(value))
            .map_err(internal)
    });

    let edit_db = services.db_arc();
    dispatcher.register("rules.edit", move |params| {
        let rule_id = params::int(params, "ruleId")?;
        let package_name = params::optional_string(params, "packageName").unwrap_or_default();
        RuleService::new(edit_db.as_ref())
            .edit(rule_id, &package_name)
            .map_err(internal)
    });

    let save_db = services.db_arc();
    dispatcher.register("rules.save", move |params| {
        let rule = params
            .and_then(|value| value.get("rule"))
            .ok_or_else(|| params::invalid("缺少参数 rule"))?;
        RuleService::new(save_db.as_ref())
            .save(rule)
            .map_err(internal)
    });

    let source_db = services.db_arc();
    dispatcher.register("rules.source.create", move |params| {
        let name = params::string(params, "name")?;
        let bucket =
            params::optional_string(params, "bucket").unwrap_or_else(|| "COUNT".to_string());
        RuleService::new(source_db.as_ref())
            .create_source(&name, &bucket)
            .map_err(internal)
    });
}

fn internal(error: String) -> BridgeError {
    BridgeError::new("INTERNAL", error)
}

/// 该结果是错误还是成功（测试与诊断用）。
pub fn is_ok(value: &Value) -> bool {
    value.get("ok").and_then(Value::as_bool).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::AppServices;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    static SEQ: AtomicU64 = AtomicU64::new(0);

    #[derive(Default)]
    struct MemorySettings(
        std::sync::Mutex<std::collections::BTreeMap<String, String>>,
    );

    impl crate::platform::SettingsStore for MemorySettings {
        fn contains(&self, key: &str) -> bool {
            self.0.lock().unwrap().contains_key(key)
        }
        fn get(&self, key: &str) -> String {
            self.0.lock().unwrap().get(key).cloned().unwrap_or_default()
        }
        fn put(&self, key: &str, value: &str) {
            self.0.lock().unwrap().insert(key.to_string(), value.to_string());
        }
    }

    fn services() -> AppServices {
        let path = std::env::temp_dir().join(format!(
            "lb-bridge-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        AppServices::new(Arc::new(crate::db::Db::open(&path).unwrap()))
            .with_settings(Arc::new(MemorySettings::default()))
    }

    fn task_payload() -> Value {
        json!({
            "id": 0,
            "title": "喝水",
            "sourceKey": "MANUAL",
            "bucket": "FLAG",
            "threshold": 1.0,
            "weight": 1.0,
            "remindLevel": "WEAK",
            "doneRemindLevel": "NONE",
            "doneToastEnabled": true,
            "windowOffsetMinutes": 5,
            "ruleId": 0,
            "timeSource": "FOLLOW_RULE",
            "enabled": true,
            "schedule": {
                "windows": [{ "startMinute": 0, "endMinute": 1440 }],
                "startDate": "",
                "endDate": "",
                "repeatType": "DAILY",
                "weekdays": [],
                "anchorDay": 1,
                "anchorMonth": 1,
            },
        })
    }

    #[test]
    fn 全部桥方法都已注册且未迁移项明确报错() {
        assert_eq!(MIGRATED_METHODS.len(), 95);
        let mut dispatcher = Dispatcher::new();
        register_all(&mut dispatcher, None);
        let registered = dispatcher.implemented_methods();
        for method in ["core.version", "system.usage", "system.trim"] {
            assert!(registered.contains(&method), "缺少注册：{method}");
        }
        // 3 个内核方法 + surface.enter + surface.skin.* 等宿主扩展都不依赖业务服务
        assert_eq!(registered.len(), BRIDGE_METHODS.len() + 4);
        for method in BRIDGE_METHODS {
            assert!(registered.contains(&method), "缺少注册：{method}");
        }
        for method in MIGRATED_METHODS {
            assert!(BRIDGE_METHODS.contains(&method), "迁移清单里出现了不存在的桥方法：{method}");
        }
        // 插件实例方法只随业务服务注册（旧 Kotlin 兜底桥不实现），单独校验
        let services = services();
        let mut with_services = Dispatcher::new();
        register_all(&mut with_services, Some(&services));
        let registered_with_services = with_services.implemented_methods();
        for method in [
            "plugin.instance.list",
            "plugin.instance.create",
            "plugin.instance.rename",
            "plugin.instance.delete",
        ] {
            assert!(registered_with_services.contains(&method), "缺少注册：{method}");
        }
        // 88 个业务方法已全部迁移，未注册的方法只能是不存在的名字
        let envelope = dispatcher.dispatch("plugin.not.exists", None);
        assert_eq!(envelope["error"]["code"], "METHOD_NOT_FOUND");
    }

    #[test]
    fn 已迁移方法不再返回未迁移错误() {
        let services = services();
        let mut dispatcher = Dispatcher::new();
        register_all(&mut dispatcher, Some(&services));
        for method in MIGRATED_METHODS {
            let params = match method {
                "panel.card.add" => json!({ "tabId": "builtin_panel", "type": "TODO" }),
                "panel.card.delete" => json!({ "tabId": "builtin_panel", "cardId": "none" }),
                "panel.card.enabled" => json!({ "cardId": "none", "enabled": true }),
                "panel.card.move" => json!({ "tabId": "builtin_panel", "cardId": "none", "to": 0 }),
                "panel.card.moveTab" => json!({ "cardId": "none", "fromTabId": "builtin_panel", "toTabId": "builtin_panel" }),
                "panel.card.config" => json!({ "tabId": "builtin_panel", "cardId": "none", "configJson": "{}" }),
                "panel.card.rebind" => json!({ "tabId": "builtin_panel", "cardId": "none", "sourceKey": "s" }),
                "panel.chart.data" => json!({ "tabId": "builtin_panel" }),
                "panel.tab.create" => json!({ "name": "t" }),
                "panel.tab.rename" => json!({ "tabId": "builtin_panel", "name": "t" }),
                "panel.tab.delete" => json!({ "tabId": "none" }),
                "panel.tab.move" => json!({ "tabId": "builtin_panel", "to": 0 }),
                "panel.tab.enabled" => json!({ "tabId": "builtin_panel", "enabled": true }),
                "panel.task.get" => json!({ "taskId": 0 }),
                "panel.task.save" => json!({ "task": task_payload() }),
                "panel.task.delete" => json!({ "taskId": 0 }),
                "panel.task.enabled" => json!({ "taskId": 0, "enabled": true }),
                "panel.task.markDone" => json!({ "taskId": 0 }),
                "log.page" => json!({ "limit": 10, "offset": 0 }),
                "plugin.proxy.configure" => json!({ "enabled": false }),
                "plugin.proxy.token" => json!({ "pluginId": "p" }),
                "plugin.proxy.allowlist" => json!({ "pluginId": "p" }),
                "plugin.proxy.allowlist.set" => json!({ "pluginId": "p", "entries": [] }),
                "settings.get" => json!({ "key": "theme_mode" }),
                "settings.set" => json!({ "key": "theme_mode", "value": "DARK" }),
                "settings.collection.set" => json!({ "interval": "DAILY" }),
                "settings.capture.set" => json!({ "pauseOnScreenOff": false }),
                "rules.toggle" => json!({ "id": 0, "enabled": true }),
                "rules.delete" => json!({ "id": 0 }),
                "rules.edit" => json!({ "ruleId": 0 }),
                "rules.save" => json!({ "rule": { "packageName": "", "sourceKey": "" } }),
                "rules.source.create" => json!({ "name": "新源", "bucket": "COUNT" }),
                "metrics.create" => json!({ "name": "指标" }),
                "notice.match.test" => json!({ "packageName": "com.demo" }),
                "remind.test" => json!({ "action": "create" }),
                "app.native.open" => json!({ "key": "notification" }),
                "panel.sourceHealth.open" => json!({ "actionKey": "usage" }),
                "plugin.overwrite" => json!({ "confirm": false }),
                "plugin.trust" => json!({ "archiveName": "demo.jsplugin" }),
                "plugin.deletePending" => json!({ "archiveName": "demo.jsplugin" }),
                "plugin.enabled" => json!({ "pluginId": "com.demo", "enabled": true }),
                "plugin.uninstall" => json!({ "pluginId": "com.demo", "clearData": false }),
                "plugin.clearData" => json!({ "pluginId": "com.demo" }),
                "plugin.sync" => json!({ "pluginId": "com.demo" }),
                "plugin.auth" => json!({ "pluginId": "com.demo", "intent": "OPEN" }),
                "plugin.detail" => json!({ "pluginId": "com.demo" }),
                "plugin.detail.raw" => json!({ "pluginId": "com.demo", "to": "2026-11-30" }),
                "plugin.detail.order.get" => json!({ "pluginId": "com.demo" }),
                "plugin.detail.order.set" => json!({ "pluginId": "com.demo", "mode": "custom" }),
                "plugin.action" => json!({ "pluginId": "com.demo", "actionId": "refresh" }),
                "plugin.session.submit" => json!({ "pluginId": "com.demo", "key": "chat", "text": "hi" }),
                "plugin.web.page" => json!({ "pluginId": "com.demo" }),
                "plugin.web.config" => json!({ "pluginId": "com.demo", "instanceId": "" }),
                "http.fetch" => json!({ "pluginId": "com.demo", "url": "https://example.com" }),
                "panel.widget.tree" => json!({ "pluginId": "com.demo", "widgetId": "w1" }),
                "app.task.cancel" => json!({ "taskId": 0 }),
                "workflow.get" => json!({ "id": 0 }),
                "workflow.save" => json!({ "job": { "name": "" } }),
                "workflow.delete" => json!({ "id": 0 }),
                "workflow.enabled" => json!({ "id": 0, "enabled": true }),
                "workflow.run" => json!({ "id": 0 }),
                _ => json!({}),
            };
            let envelope = dispatcher.dispatch(method, Some(&params));
            assert_eq!(envelope["ok"], true, "{method} 应返回成功信封：{envelope}");
        }
    }

    #[test]
    fn 仪表盘方法覆盖后返回真实数据() {
        let services = services();
        let mut dispatcher = Dispatcher::new();
        register_all(&mut dispatcher, Some(&services));

        let list = dispatcher.dispatch("panel.list", None);
        assert_eq!(list["ok"], true);
        assert_eq!(
            list["result"]["tabs"].as_array().unwrap().len(),
            crate::services::dashboard::BUILTIN_TABS.len()
        );

        let created = dispatcher.dispatch(
            "panel.tab.create",
            Some(&json!({ "name": "自定义" })),
        );
        assert_eq!(created["ok"], true);
        let tab_id = created["result"]["tabId"].as_str().unwrap().to_string();

        let added = dispatcher.dispatch(
            "panel.card.add",
            Some(&json!({ "tabId": tab_id, "type": "METRIC", "sourceKey": "plugin:x", "metricKey": "STEP" })),
        );
        assert_eq!(added["result"]["ok"], true);

        let duplicate = dispatcher.dispatch(
            "panel.card.add",
            Some(&json!({ "tabId": tab_id, "type": "METRIC", "sourceKey": "plugin:x", "metricKey": "STEP" })),
        );
        assert_eq!(duplicate["result"]["ok"], false);

        let renamed = dispatcher.dispatch(
            "panel.tab.rename",
            Some(&json!({ "tabId": tab_id, "name": "改名" })),
        );
        assert_eq!(renamed["result"], true);

        let removed = dispatcher.dispatch("panel.tab.delete", Some(&json!({ "tabId": tab_id })));
        assert_eq!(removed["result"], true);
    }

    struct FakeBackend;

    impl crate::proxy::ProxyBackend for FakeBackend {
        fn manifest_allowlist(&self, _plugin_id: &str) -> Option<Vec<String>> {
            Some(vec!["api.example.com".into()])
        }

        fn effective_allowlist(&self, plugin_id: &str) -> Option<Vec<String>> {
            self.manifest_allowlist(plugin_id)
        }

        fn fetch(
            &self,
            _plugin_id: &str,
            _request: crate::proxy::FetchRequest,
        ) -> crate::proxy::FetchResult {
            crate::proxy::FetchResult {
                ok: false,
                status: 0,
                headers: Default::default(),
                body: String::new(),
                body_base64: None,
                error: Some("测试不发起网络".into()),
            }
        }
    }

    fn proxy_services() -> AppServices {
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let base = std::env::temp_dir();
        let db_path = base.join(format!("lb-bridge-proxy-{}-{seq}.db", std::process::id()));
        let store_path = base.join(format!("lb-bridge-proxy-{}-{seq}.json", std::process::id()));
        let _ = std::fs::remove_file(&db_path);
        let _ = std::fs::remove_file(&store_path);
        let db = crate::db::Db::open(&db_path).unwrap();
        let store = crate::proxy::ProxyStore::open(&store_path);
        let service = crate::proxy::ProxyService::new(store, Arc::new(FakeBackend));
        AppServices::new(Arc::new(db)).with_proxy(Arc::new(service))
    }

    #[test]
    fn 代理方法返回装配后的真实状态() {
        let services = proxy_services();
        let mut dispatcher = Dispatcher::new();
        register_all(&mut dispatcher, Some(&services));

        let status = dispatcher.dispatch("plugin.proxy.status", None);
        assert_eq!(status["ok"], true);
        assert_eq!(status["result"]["available"], true);
        assert_eq!(status["result"]["running"], false);

        let configured = dispatcher.dispatch(
            "plugin.proxy.configure",
            Some(&json!({ "enabled": false, "host": "127.0.0.1", "port": 0 })),
        );
        assert_eq!(configured["ok"], true, "{configured}");
        assert_eq!(configured["result"]["enabled"], false);

        let invalid_host = dispatcher.dispatch(
            "plugin.proxy.configure",
            Some(&json!({ "enabled": false, "host": "10.0.0.1" })),
        );
        assert_eq!(invalid_host["result"]["message"], "绑定地址只支持 127.0.0.1 或 0.0.0.0");

        let token = dispatcher.dispatch(
            "plugin.proxy.token",
            Some(&json!({ "pluginId": "p1" })),
        );
        let first = token["result"]["token"].as_str().unwrap().to_string();
        assert!(!first.is_empty());
        let again = dispatcher.dispatch(
            "plugin.proxy.token",
            Some(&json!({ "pluginId": "p1" })),
        );
        assert_eq!(again["result"]["token"], first);
        let rotated = dispatcher.dispatch(
            "plugin.proxy.token",
            Some(&json!({ "pluginId": "p1", "rotate": true })),
        );
        assert_ne!(rotated["result"]["token"], first);

        let allowlist = dispatcher.dispatch(
            "plugin.proxy.allowlist",
            Some(&json!({ "pluginId": "p1" })),
        );
        assert_eq!(allowlist["result"]["manifest"][0], "api.example.com");
        assert_eq!(allowlist["result"]["overridden"], false);
        assert!(allowlist["result"]["override"].is_null());

        let saved = dispatcher.dispatch(
            "plugin.proxy.allowlist.set",
            Some(&json!({ "pluginId": "p1", "entries": ["*.foo.com"] })),
        );
        assert_eq!(saved["result"]["override"][0], "*.foo.com");
        assert_eq!(saved["result"]["overridden"], true);

        let reset = dispatcher.dispatch(
            "plugin.proxy.allowlist.set",
            Some(&json!({ "pluginId": "p1", "reset": true })),
        );
        assert_eq!(reset["result"]["overridden"], false);

        let audit = dispatcher.dispatch("plugin.proxy.audit", None);
        assert_eq!(audit["ok"], true);
        assert_eq!(audit["result"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn 设置方法读写并按未装配降级() {
        let services = services();
        let mut dispatcher = Dispatcher::new();
        register_all(&mut dispatcher, Some(&services));

        let missing = dispatcher.dispatch("settings.get", Some(&json!({ "key": "theme_mode" })));
        assert_eq!(missing["ok"], true);
        assert!(missing["result"].is_null(), "未设置过的键应返回 null");

        let saved = dispatcher.dispatch(
            "settings.set",
            Some(&json!({ "key": "theme_mode", "value": "DARK" })),
        );
        assert_eq!(saved["ok"], true);
        assert!(saved["result"].is_null());

        let read = dispatcher.dispatch("settings.get", Some(&json!({ "key": "theme_mode" })));
        assert_eq!(read["result"], "DARK");

        let collection = dispatcher.dispatch("settings.collection", None);
        assert_eq!(collection["result"]["supportsAutoRefresh"], false);
        assert_eq!(collection["result"]["interval"], "OFF");

        let capture = dispatcher.dispatch("settings.capture", None);
        assert_eq!(capture["result"]["available"], false);
        assert_eq!(capture["result"]["pauseOnScreenOff"], true);

        assert_eq!(
            dispatcher.dispatch(
                "settings.collection.set",
                Some(&json!({ "interval": "DAILY" }))
            )["result"],
            false
        );
        assert_eq!(
            dispatcher.dispatch(
                "settings.capture.set",
                Some(&json!({ "pauseOnScreenOff": false }))
            )["result"],
            false
        );
    }

    #[test]
    fn 参数缺失返回参数错误而不是内部错误() {
        let services = services();
        let mut dispatcher = Dispatcher::new();
        register_all(&mut dispatcher, Some(&services));
        let envelope = dispatcher.dispatch("panel.tab.rename", Some(&json!({ "tabId": "x" })));
        assert_eq!(envelope["error"]["code"], "PARAM_INVALID");
    }

    #[test]
    fn 未知方法仍是方法不存在() {
        let mut dispatcher = Dispatcher::new();
        register_all(&mut dispatcher, None);
        let envelope = dispatcher.dispatch("nope.nope", None);
        assert_eq!(envelope["error"]["code"], "METHOD_NOT_FOUND");
    }

    /// 只提供刷新结果的宿主：数据集授权桥只依赖摘要里的声明与实例。
    struct DatasetOnlyHost(Vec<crate::platform::plugin::PluginSummary>);

    impl crate::platform::plugin::PluginHost for DatasetOnlyHost {
        fn engine_available(&self) -> bool {
            true
        }
        fn refresh(&self) -> Vec<crate::platform::plugin::PluginSummary> {
            self.0.clone()
        }
        fn pending(&self) -> Vec<crate::platform::plugin::PendingPlugin> {
            Vec::new()
        }
        fn broken(&self) -> Vec<crate::platform::plugin::PendingPlugin> {
            Vec::new()
        }
        fn install(&self, _: &str) -> crate::platform::plugin::PluginInstallResult {
            crate::platform::plugin::PluginInstallResult::Failed {
                reason: "test".to_string(),
            }
        }
        fn confirm_overwrite(&self, _: &str) -> bool {
            false
        }
        fn discard_staged(&self) {}
        fn trust(&self, _: &str, _: &[String]) -> bool {
            false
        }
        fn revoke_trust(&self, _: &str) -> bool {
            false
        }
        fn uninstall(&self, _: &str, _: bool) -> bool {
            false
        }
        fn clear_plugin_data(&self, _: &str) -> bool {
            false
        }
        fn uninstall_pending(&self, _: &str) -> bool {
            false
        }
    }

    fn dataset_host() -> Arc<dyn crate::platform::plugin::PluginHost> {
        use crate::platform::plugin::{
            PluginDatasetConsumptionSummary, PluginDatasetDeclarationSummary, PluginSummary,
        };
        Arc::new(DatasetOnlyHost(vec![
            PluginSummary {
                plugin_id: "com.provider".to_string(),
                display_name: "提供方".to_string(),
                trusted: true,
                datasets: vec![PluginDatasetDeclarationSummary {
                    key: "bills".to_string(),
                    schema: 1,
                    display_name: Some("账单".to_string()),
                }],
                ..Default::default()
            },
            PluginSummary {
                plugin_id: "com.consumer".to_string(),
                display_name: "消费方".to_string(),
                trusted: true,
                consumes: vec![PluginDatasetConsumptionSummary {
                    provider: "com.provider".to_string(),
                    key: "bills".to_string(),
                    schema: 1,
                }],
                ..Default::default()
            },
        ]))
    }

    #[test]
    fn 数据集授权桥完成发布授权读取与撤销闭环() {
        use crate::plugins::dataset::{
            DatasetPublishRecord, DatasetPublishRequest, DatasetWriteMode,
            DEFAULT_MAX_RECORD_BYTES, DEFAULT_MAX_RECORDS,
        };
        use crate::plugins::dataset_store;

        let path = std::env::temp_dir().join(format!(
            "lb-dataset-bridge-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        let db = Arc::new(crate::db::Db::open(&path).unwrap());
        let services = AppServices::new(db.clone())
            .with_settings(Arc::new(MemorySettings::default()))
            .with_plugin_host(dataset_host());

        // provider 先发布一条数据，授权列表才会给出可授权的账号实例
        dataset_store::publish(
            &db,
            &DatasetPublishRequest {
                provider_plugin_id: "com.provider".to_string(),
                provider_instance_id: String::new(),
                dataset_key: "bills".to_string(),
                schema_version: 1,
                mode: DatasetWriteMode::Upsert,
                cursor: String::new(),
                records: vec![DatasetPublishRecord {
                    id: "b1".to_string(),
                    timestamp: 1,
                    payload: r#"{"amount":18}"#.to_string(),
                }],
                max_records: DEFAULT_MAX_RECORDS,
                max_record_bytes: DEFAULT_MAX_RECORD_BYTES,
                retention_days: None,
            },
        )
        .unwrap();

        let mut dispatcher = Dispatcher::new();
        register_all(&mut dispatcher, Some(&services));

        let listed = dispatcher.dispatch(
            "plugin.dataset.auth.list",
            Some(&json!({ "pluginId": "com.consumer" })),
        );
        assert_eq!(listed["ok"], true);
        let rows = listed["result"]["consumer"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["providerName"], "提供方");
        assert_eq!(rows[0]["instances"][0], "");

        let granted = dispatcher.dispatch(
            "plugin.dataset.auth.grant",
            Some(&json!({
                "consumerPluginId": "com.consumer",
                "providerPluginId": "com.provider",
                "providerInstanceId": "",
                "datasetKey": "bills",
                "schemaVersion": 1,
            })),
        );
        assert_eq!(granted["ok"], true);
        let digest = granted["result"]["declarationDigest"]
            .as_str()
            .unwrap()
            .to_string();
        let request = crate::plugins::dataset::DatasetGrantRequest {
            consumer_plugin_id: "com.consumer".to_string(),
            provider_plugin_id: "com.provider".to_string(),
            provider_instance_id: String::new(),
            dataset_key: "bills".to_string(),
            schema_version: 1,
        };
        assert!(dataset_store::grant_is_valid(&db, &request, &digest).unwrap());

        // 未发布的账号实例不能授权
        let missing = dispatcher.dispatch(
            "plugin.dataset.auth.grant",
            Some(&json!({
                "consumerPluginId": "com.consumer",
                "providerPluginId": "com.provider",
                "providerInstanceId": "inst_missing",
                "datasetKey": "bills",
                "schemaVersion": 1,
            })),
        );
        assert_eq!(missing["error"]["code"], "DATASET_INSTANCE_MISSING");

        let revoked = dispatcher.dispatch(
            "plugin.dataset.auth.revoke",
            Some(&json!({
                "consumerPluginId": "com.consumer",
                "providerPluginId": "com.provider",
                "providerInstanceId": "",
                "datasetKey": "bills",
                "schemaVersion": 1,
            })),
        );
        assert_eq!(revoked["result"]["revoked"], 1);
        assert!(!dataset_store::grant_is_valid(&db, &request, &digest).unwrap());
    }

    #[test]
    fn 任务写接口可登记上报取消与结束() {
        let services = services();
        let mut dispatcher = Dispatcher::new();
        register_all(&mut dispatcher, Some(&services));

        let started = dispatcher.dispatch(
            "app.task.start",
            Some(&json!({ "title": "同步账单（测试）", "detail": "准备中" })),
        );
        let task_id = started["result"]["taskId"]
            .as_i64()
            .expect("应返回任务 id");

        let progressed = dispatcher.dispatch(
            "app.task.progress",
            Some(&json!({ "taskId": task_id, "detail": "已处理 3 / 10 条" })),
        );
        assert_eq!(progressed["result"]["ok"], true);

        let snapshot = dispatcher.dispatch("app.tasks", None);
        let list = snapshot["result"]["tasks"].as_array().unwrap();
        let task = list
            .iter()
            .find(|item| item["id"] == task_id)
            .expect("快照里应能找到刚登记的任务");
        assert_eq!(task["detail"], "已处理 3 / 10 条");

        let before = dispatcher.dispatch(
            "app.task.cancelled",
            Some(&json!({ "taskId": task_id })),
        );
        assert_eq!(before["result"]["cancelled"], false);

        let cancel = dispatcher.dispatch("app.task.cancel", Some(&json!({ "taskId": task_id })));
        assert_eq!(cancel["result"]["ok"], true);
        let after = dispatcher.dispatch(
            "app.task.cancelled",
            Some(&json!({ "taskId": task_id })),
        );
        assert_eq!(after["result"]["cancelled"], true);

        let finished = dispatcher.dispatch(
            "app.task.finish",
            Some(&json!({ "taskId": task_id, "detail": "完成" })),
        );
        assert_eq!(finished["result"]["ok"], true);
    }
}
