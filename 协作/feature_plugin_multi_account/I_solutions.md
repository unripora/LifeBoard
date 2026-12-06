# I 设计：插件多账号实例（加列方案 A）

## 决策记录

| 编号 | 选项 | 结论 | 理由 |
|------|------|------|------|
| D1 | 拆包 vs 宿主实例 | 宿主实例 | 用户明确要求「改进而非弥补」；拆包会复制源码与升级流程 |
| D2 | 作用域键 vs 显式加列 | **显式加列（A）** | 用户拍板；数据模型更规整，便于后续按账号聚合 |
| D3 | 默认实例标识 | `instanceId = ''` | 老数据、老卡片、老任务零迁移可用 |
| D4 | 删实例 | 保留历史指标 | 用户确认 |
| D5 | 状态型指标 | 不跨实例聚合 | 180/240 是状态，不能求和 |
| D6 | 落地节奏 | 桌面先行、安卓同轮跟进 | 允许分批验收，但共享层一次改到位 |

### 为什么必须改宿主（AGENTS.md 判定记录）

- **插件侧无法解决**：凭据、QuickJS 运行槽位、数据目录、Cookie jar、采集调度均由宿主独占，插件拿不到也无法为自己分区。
- **改动具有普遍适配性**：实例是宿主对所有插件统一提供的维度，mihealth / dsh / 异环 以及后续插件都直接受益，不是为某一个插件的某处调用定制。

## 1. 实例标识

| 项 | 定义 |
|----|------|
| `instanceId` | 默认实例为 `''`；新实例为 `inst_` + 12 位随机 hex |
| `label` | 用户可编辑，默认取登录成功后的 `accountName`，失败时用「账号 N」 |
| 唯一性 | `instanceId` 全局唯一；`(pluginId, label)` 不强制唯一 |
| 生成方式 | 不取自增 id：指标行会随同步到其他设备，自增 id 可能与对端本地实例撞号，导致历史指标被错误归属 |

## 2. 数据模型

### 2.1 新增 `plugin_instance`

```sql
CREATE TABLE `plugin_instance` (
    `instanceId` TEXT NOT NULL,
    `pluginId`   TEXT NOT NULL,
    `label`      TEXT NOT NULL,
    `createdAt`  INTEGER NOT NULL,
    `updatedAt`  INTEGER NOT NULL,
    `deletedAt`  INTEGER,              -- 软删：保留历史指标，UI 显示「已移除」
    PRIMARY KEY(`instanceId`)
);
CREATE INDEX `index_plugin_instance_pluginId` ON `plugin_instance`(`pluginId`);
```

- 默认实例在「插件安装/信任」时懒创建一行（`instanceId=''`，`label='默认账号'`）；读不到时兜底视为存在。
- 不参与多设备同步：实例是设备本地身份，凭据本身也不同步。

### 2.2 主键变更（迁移 21.sqm → v22）

| 表 | 新主键 |
|----|--------|
| `metric` | `(sourceType, instanceId, date, bucket)` |
| `source_health` | `(sourceType, instanceId)` |
| `plugin_credential` | `(pluginId, instanceId, slot)` |
| `plugin_metric_query` | `(pluginId, instanceId, date, metricKey)` |

迁移模式（单事务、复制后重建索引）：

```sql
CREATE TABLE `metric_new` (
    ... 原列 ...,
    `instanceId` TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(`sourceType`, `instanceId`, `date`, `bucket`)
);
INSERT INTO `metric_new` (sourceType, instanceId, date, bucket, value, updatedAt)
SELECT sourceType, '', date, bucket, value, updatedAt FROM `metric`;
DROP TABLE `metric`;
ALTER TABLE `metric_new` RENAME TO `metric`;
CREATE INDEX ...;
```

> 列顺序以现有 `.sq` 为准，实施时逐表核对；`updatedAt` 由迁移原样保留。

### 2.3 增量列（不重建主键）

- `plugin_raw_record.instanceId TEXT NOT NULL DEFAULT ''`，索引补 `(pluginId, instanceId, date)`。
- `dashboard_card.instanceId TEXT NOT NULL DEFAULT ''`。
- `task.instanceId TEXT NOT NULL DEFAULT ''`。
- `capture_rule.instanceId TEXT NOT NULL DEFAULT ''`。

### 2.4 不变的

- `metric_meta`：同一插件指标的元数据（名称、单位、桶）与账号无关，保持 `sourceType` 单主键。
- `metric.sourceType` 格式：仍是 `PLUGIN_<pluginId>:<metricKey>`，**不拼实例**。实例只存在于列里。

## 3. 作用域在宿主内怎么传

引入内部值对象（两端同构，不是插件契约）：

```
PluginScope(pluginId: String, instanceId: String = "")
```

传递链：

1. **运行时**：桌面 `workers` 的 key = `PluginScope`；安卓 `JsPluginLoader` 条目 = `(LoadedPlugin, instance)`。
2. **上下文**：`HostContext` / Rust `HostContext` 持有一个 `PluginScope`；`ctx.pluginId()` 仍返回 manifest id，插件源码零改动。
3. **凭据**：`CredentialVault` 增加实例参数，SQL 落 `instanceId`。
4. **采集**：`collect_now/collect_date` 接收 `PluginScope`；一个实例失败不影响其他实例。
5. **写入**：`write_metrics` / `record_health` / 原始记录统一写 `instanceId`。
6. **绑定**：`SourceRef.Plugin` 增加 `instanceId`；卡片、任务、规则按 `(sourceKey, instanceId)` 认源。
7. **展示**：`PluginSummary.instances: List<PluginInstance>`，UI 不再假设「一插件一账号」。

## 4. 兼容策略

| 场景 | 处理 |
|------|------|
| 老库升级 | 所有实例列默认 `''`，即默认实例；历史指标、卡片、任务、规则全部继续可用 |
| 老卡片/任务绑定 | `instanceId=''`，指向默认实例；UI 显示为「默认账号」 |
| 数据目录 | 默认实例沿用旧路径；新实例使用 `plugin_data/<pluginId>/<instanceId>/` |
| 多设备同步 | 快照格式版本 +1；写入端只取本地表存在的列；旧端收到新版本时明确报「版本不支持」，禁止半写入 |
| 备份归档 | 归档版本同样 +1，读旧归档时按缺列补 `''` |

## 5. 展示与生命周期语义

| 场景 | 规则 |
|------|------|
| 状态型指标（180/240） | 每个实例独立显示，不求和、不取平均 |
| 顶栏卡片 | 显示为「插件名·账号名」；同一插件的多实例各占一张卡 |
| 趋势图 | 默认单实例；多选留到后续，不做隐式合并 |
| 删除实例 | 撤销凭据 → 停运行槽位 → 删原始记录/查询痕迹 → 保留 `metric`/`source_health` → `plugin_instance.deletedAt` 置位 |
| 重新登录 | 只重建凭据与运行槽位，实例 id 不变，历史指标继续挂在该实例下 |
| 覆盖安装插件 | 沿用现有规则：回到未信任状态，需重新信任；实例与历史数据保留 |

## 6. 被否决的方案（留档）

- **作用域键**（`PLUGIN_id#inst:metric`）：改动面更小，但用户明确选择加列，且希望在数据库层直接看到账号维度。不再展开。
- **一账号一包**：复制源码、升级要装两次、插件市场语义混乱。
- **一实例一数据库**：迁移、同步、备份全部要按库拆分，成本远高于收益。

## 7. 明确不做

- 跨实例汇总/对比图表。
- 实例级权限、实例分享。
- 插件侧的账号管理 UI（插件仍只负责登录流程）。

## 8. 身份键收口（自查补充）

实例不是只加一列，所有「认一个插件」的键都要能区分实例，否则会出现静默串号：

| 身份 | 现状 | 目标 |
|------|------|------|
| 指标写入 | 桌面 `write_metrics`；安卓 `MetricWriter`，但 `DailyAggregateWorker` 自行拼 `ContentValues` | 只保留这两个入口，`instanceId` 必传；禁止绕过直写 `metric` |
| 运行槽位 | `pluginId` | `(pluginId, instanceId)` |
| 会话 / 通知 tag | `plugin:<id>` | `plugin:<id>:<instanceId>` |
| 插件页路由 | `plugin.page(pluginId)` | 增加 `instanceId` |
| 页序 | `plugin:<id>` | `plugin:<id>:<instanceId>` |
| 顶栏卡片 | `(pluginId, widgetId)` | `(pluginId, instanceId, widgetId)` |
| 清除粒度 | 按 `pluginId` | 单实例 / 该插件全部实例 / 插件全量 |

补充约束：

- `instanceId` 由宿主生成（`inst_` + hex），绝不来自用户输入；`label` 只用于显示，不进入文件路径。
- 删除实例只清凭据、运行时、原始记录与查询痕迹，`metric` / `source_health` 保留并随软删标记展示。

