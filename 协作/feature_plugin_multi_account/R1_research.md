# R1 调研：插件多账号实例

## 1. 现状事实

### 1.1 宿主目前只有「插件」一个维度

- `plugin_credential` 主键 `(pluginId, slot)`，一个插件只有一组凭据槽。
- `metric` 主键 `(sourceType, date, bucket)`，插件指标的 `sourceType` 形如 `PLUGIN_<pluginId>:<metricKey>`。
- `source_health` 主键 `sourceType`。
- `plugin_metric_query` 主键 `(pluginId, date, metricKey)`。
- `plugin_raw_record` 仅按 `pluginId` 建索引。
- 全仓库检索 `instanceId` / `instance_id`：0 处。

结论：账号维度在宿主侧完全不存在，账号名由插件 `authState()` 自己返回，宿主不解析。

### 1.2 两端宿主是两套实现，共享同一套 schema

| 层 | 桌面 | 安卓 |
|----|------|------|
| 运行时装载 | `src-tauri/src/plugins/mod.rs`（`workers: HashMap<String, Arc<RuntimeWorker>>`） | `app/.../plugin/js/JsPluginLoader.kt`（约 1319 行） |
| 调用/写指标 | `src-tauri/src/plugins/invoker.rs`（`write_metrics`） | `app/.../platform/AndroidPluginInvoker.kt` |
| 上下文/凭据 | `src-tauri/src/plugins/context.rs` | `shared/src/jvmMain/.../host/HostPluginContext.kt` |
| 采集源注册 | 插件由调度器按 `plugin_id` 驱动 | `app/.../source/SourceProviderRegistry.kt` |
| 健康检查 | `rust/lifeboard-core` | `app/.../health/SourceHealthChecker.kt` |
| 表结构与查询 | SQLDelight `shared/src/commonMain/sqldelight/...`（两端共用） | 同左 |
| 指标仓储 | `MetricStore.kt`（共用） | 同左 |
| 凭据仓储 | `CredentialVault.kt`（共用） | 同左 |
| 插件契约 | `plugin-api/.../SourceRef.kt` 等（共用） | 同左 |

## 2. 影响面清单

### 2.1 数据库（schema v21 → v22）

| 表 | 改动 | 是否需要重建主键 |
|----|------|------------------|
| `metric` | 加 `instanceId`，主键变 `(sourceType, instanceId, date, bucket)` | 是 |
| `source_health` | 加 `instanceId`，主键变 `(sourceType, instanceId)` | 是 |
| `plugin_credential` | 加 `instanceId`，主键变 `(pluginId, instanceId, slot)` | 是 |
| `plugin_metric_query` | 加 `instanceId`，主键变 `(pluginId, instanceId, date, metricKey)` | 是 |
| `plugin_raw_record` | 加 `instanceId`，索引补实例 | 否（自增主键） |
| `dashboard_card` | 加 `instanceId`（绑定指标/图表时使用） | 否 |
| `task` | 加 `instanceId`（完成条件绑定账号） | 否 |
| `capture_rule` | 加 `instanceId`（采集目标绑定账号） | 否 |
| `plugin_instance` | **新增**：实例注册表 | 新增表 |
| `metric_meta` | **不变**：元数据与实例无关 | 否 |

### 2.2 契约与模型

- `plugin-api`：`SourceRef.Plugin` 增加 `instanceId`；新增 `PluginInstance`；`PluginSummary` 带实例列表。
- `MetricRecord` / `SourceHealth` 增加 `instanceId`。
- 凭据作用域：`CredentialVault`、`PluginManager.authState()` 需要实例参数。

### 2.3 桌面宿主

- `workers` 的 key 从 `pluginId` 改为 `(pluginId, instanceId)`。
- `HostContext` 绑定实例：凭据、原始记录、查询痕迹、指标读取全部带 `instanceId`。
- `DesktopInvoker::write_metrics` 写入 `instanceId`。
- `platform::plugin::PluginInvoker` 的 `collect_now` / `collect_date` / `auth_state` / `header_ui` 等方法需要实例入参。
- 数据目录：默认实例沿用旧路径，新实例放子目录；Cookie jar、会话、健康缓存按实例分区。
- 顶栏卡片与仪表盘 widget 配置增加 `instanceId`。

### 2.4 安卓宿主

- `JsPluginLoader` 按 `(插件, 实例)` 装载运行条目。
- `PluginDataSource` 每个实例一份。
- `SourceProviderRegistry` 的 provider 身份必须包含 `instanceId`——当前按 `source.key` 去重，A 方案下两个实例的 `source.key` 完全相同，会被 [JsPluginLoader.kt](file:///f:/小智的仓库/LifeBoard/app/src/main/java/com/lifeboard/server/plugin/js/JsPluginLoader.kt#L191-L205) 的 `distinctBy { it.source.key }` 丢掉一个。
- `DailyAggregateWorker` 写指标时带 `instanceId`。
- `SourceHealthChecker` 按实例检查。
- `PluginManager.authState(pluginId, instanceId)`。

### 2.5 多设备同步

- 快照通过 `SELECT *` 读取、按行键动态拼 `INSERT`（[snapshot.rs](file:///f:/小智的仓库/LifeBoard/rust/lifeboard-core/src/services/sync/snapshot.rs#L146-L150)、[snapshot.rs](file:///f:/小智的仓库/LifeBoard/rust/lifeboard-core/src/services/sync/snapshot.rs#L367-L410)）。
- 新增列后，旧版本设备收到新快照会因「本地表没有该列」写库失败。
- `plugin_credential`、`plugin_raw_record`、`plugin_metric_query`、`plugin_instance` 不参与同步（属于设备本地身份/安全边界）。

### 2.6 UI

- 插件列表/详情页增加实例维度。
- 顶栏卡片显示「插件名·实例名」。
- 卡片/任务/规则的绑定选择器增加账号。
- 删除实例保留历史，卡片显示「源已移除」。

## 3. 关键发现（会改变实现顺序）

1. **A 方案不是只改 `metric`**：`source.key` 保持不变，但运行时注册表、卡片、任务、规则都靠 `source.key` 认源。实例必须同时进入这些绑定点，否则采集源会互相覆盖、卡片会读错账号。
2. **迁移是最大风险**：6 张表重建主键，必须单事务 + 升级前快照 + 覆盖 21→22 的迁移测试。
3. **同步需要版本对齐**：快照版本 +1，写入端按本地表列裁剪，旧端明确报「版本不支持」，不能半途写坏库。
4. **默认实例兼容成本最低**：`instanceId = ''` 即默认实例，老数据、老卡片、老任务全部继续可用，不需要用户做任何迁移操作。

## 4. 本任务不做

- 抽卡统计、手动补签等插件业务功能。
- 跨实例聚合、账号对比图表。
- 插件市场/分享。

## 5. 待确认

- 安卓是否与桌面同轮落地（默认同轮，可分批验收）。
- 新建实例的命名来源：登录成功后取 `authState().accountName`，失败时用「账号 2」占位。
- 单插件实例上限（默认不设硬上限，UI 提示）。
