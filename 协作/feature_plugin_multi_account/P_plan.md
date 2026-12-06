# P 计划：插件多账号实例（方案 A）

## 总体顺序与依赖

```
M0 契约 + 迁移 v22
      ↓
M1 共享仓储层
      ↓
M2 桌面宿主 ──► M5 验收（异环双实例）
      ↓
M3 安卓宿主 ──► M5 验收（真机双实例）
      ↓
M4 绑定层与 UI
```

M2 完成后即可用现有异环包零改动跑两个实例，先拿到核心结论；M3/M4 不阻塞 M2 的验收。

---

## M0 契约与数据库迁移 ✅

**状态**：✅ 已完成（2026-12-06）
**目标**：schema 升到 v22，所有老数据归入默认实例，编译通过。

**变更文件**

- `shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Metric.sq`
- `shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Plugin.sq`
- `shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Dashboard.sq`
- `shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Task.sq`
- `shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Notice.sq`（`capture_rule`）
- 新增 `shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/21.sqm`
- 新增 `shared/src/commonMain/sqldelight/com/lifeboard/shared/db/PluginInstance.sq`
- `plugin-api/.../SourceRef.kt`、`MetricRecord`、`SourceHealth`、`PluginSummary`
- 迁移测试：`SchemaMigrationChainTest.kt`、`MigrationDataPreservationTest.kt`

**实施要点**

1. 新建 `plugin_instance`；默认实例 `instanceId=''` 懒创建。
2. 4 张表重建主键（`metric` / `source_health` / `plugin_credential` / `plugin_metric_query`），历史行填 `''`。
3. 4 张表只加列（`plugin_raw_record` / `dashboard_card` / `task` / `capture_rule`）。
4. `metric_meta` 与 `sourceType` 格式保持不变。
5. 同步快照格式版本 +1，写入端按本地表列裁剪；备份归档版本同样 +1。
6. 从 `plugin_credential` 的 `DISTINCT pluginId` 回填默认实例行（label 取「默认账号」）；运行时再兜底 ensure。
7. 备份恢复走动态 `write_row`（按源表列取数），无需显式列清单；**但** `rust/lifeboard-core/src/services/task_store.rs` 的 `INSERT INTO task(...)` 是显式列清单，M0 未补 `instanceId`（单实例无影响），留给 M2/M4 随业务写入路径一并处理。

**DoD**

- 全新建库 `user_version = 22`，业务表数量随常量更新。
- v21 库迁移到 v22 后：`metric` 行数不变、值不变、`instanceId` 全为 `''`。
- 迁移脚本在单事务内执行，中途失败可回滚。

**验证**

```
.\gradlew.bat :shared:desktopTest --tests "*Migration*"
```

**完成记录（2026-12-06）**

- 已改：`Metric.sq` / `Plugin.sq` / `Dashboard.sq` / `Task.sq` / `Notice.sq`、新增 `PluginInstance.sq` 与 `migrations/21.sqm`。
- 模型与契约：`MetricRecord`、`SourceHealth`、`SourceRef.Plugin` 加 `instanceId = ""`；`PluginSummary.instances`；`SourceRef.Plugin.key` 格式未变。
- 迁移前备份：桌面 `DatabaseDriverFactory.desktop.kt` 与安卓 `DatabaseDriverFactory.android.kt` 均先复制 `.pre-migration-v{from}.bak`（含 `-wal`/`-shm`，已存在不覆盖）。
- 版本号：同步快照 `FORMAT_VERSION 3`（v2 归一、v1 走 `make_portable`）；备份归档 `ARCHIVE_VERSION 2`；Rust `SCHEMA_VERSION = 22`，`schema.rs` 内嵌 `PluginInstance.sq` 与 `21.sqm`。
- 测试夹具：`SchemaMigrationChainTest`、`MigrationDataPreservationTest`、`SchemaMatchesRoomV18Test`、`SqldelightMappers` 同步补齐。
- 验证结果：`:shared:desktopTest` 全量通过（含 12 个迁移测试）；`cargo test -p lifeboard-core --lib db::` 7 通过、`services::sync` 23 通过；全量 lib 204 通过，仅剩 1 个既有失败 `bridge::methods::全部桥方法都已注册且未迁移项明确报错`（92 vs 91，未改 `bridge/methods.rs`）。

---

## M1 共享仓储层 ✅

**状态**：✅ 已完成（2026-12-06）
**目标**：所有仓储 API 显式携带 `instanceId`，默认值 `''` 保证调用方平滑过渡。

**变更文件**

- `shared/src/commonMain/kotlin/com/lifeboard/shared/repository/MetricStore.kt`
- `shared/src/commonMain/kotlin/com/lifeboard/shared/repository/CredentialVault.kt`
- `shared/src/commonMain/kotlin/com/lifeboard/shared/repository/PluginDataPurger.kt`
- `shared/src/commonMain/kotlin/com/lifeboard/shared/repository/PluginStore.kt`
- 新增 `shared/src/commonMain/kotlin/com/lifeboard/shared/repository/PluginInstanceStore.kt`
- 新增 `shared/src/commonMain/kotlin/com/lifeboard/shared/repository/sqldelight/SqldelightPluginInstanceStore.kt`
- 查询：`Metric.sq`、`Plugin.sq`、`PluginInstance.sq`；模型：`SupportRecords.kt`；装配：`DatabaseStores.kt`

**实施要点**

1. 读写指标、健康、原始记录、查询痕迹时带 `instanceId`，默认参数 `''`。
2. 凭据槽位按 `(pluginId, instanceId)` 读写；`authState` 判据不变。
3. 清除逻辑支持三种粒度：单实例、单插件全部实例、插件全量（含老数据）。
4. `PluginInstanceStore` 提供：列表、创建、改名、软删、确保默认实例。
5. 文件超过 500 行时按「实例 / 指标 / 凭据 / 清除」拆分。

**DoD**

- 两个实例写同一 `sourceKey`、同一日期，读回两条独立记录。
- 删除实例后指标仍在，`deletedAt` 有值。
- 老调用方不传 `instanceId` 时行为与今天完全一致（回归测试）。
- 审计所有隐含「`(sourceType, date)` 只有一行」假设的查询（`LIMIT 1`、`firstOrNull`、`associateBy(source.key)`），改为带实例或显式限定默认实例。

**验证**

```
.\gradlew.bat :shared:desktopTest
```

**完成记录（2026-12-06）**

- 指标：`selectMetric` / `selectSourceRange` / `latestDateWithBucket` / `incrementMetricValue` / `deleteMetricsBySource` 全部带 `instanceId`；写入取 `MetricRecord.instanceId`。
- 健康度：`source_health` 读写按 `(sourceType, instanceId)`；可空列与主键已在 M0 就位。
- 凭据 / 原始记录 / 查询痕迹：读写均带 `instanceId`，新增按实例删除的查询；`deleteByPlugin` 保持「全账号」语义。
- 新增实例仓储：`list` / `get` / `ensureDefault` / `create` / `rename` / `softDelete`；默认实例懒创建且不会复活已软删的默认账号。
- 清理粒度：新增 `PluginDataPurger.purgeInstance`（只清单实例，不动插件私有目录与插件级 `metric_meta`）。
- 顺带修正 M0 缺陷：`plugin_instance` 主键由 `instanceId` 改为 `(pluginId, instanceId)`——默认实例 `''` 每个插件各一条，单列主键会让第二个插件插不进去；同步修正 `21.sqm`、schema 基线与迁移用例（双插件回填）。
- 顺带修正 Rust `schema.rs` 的结构提取：单行 `CREATE INDEX ...;` 原先会把后续命名查询一起吞进 DDL。
- 验证：`:shared:desktopTest` 540 通过 0 失败（含新增 9 个多实例用例）；Rust `db::` 7 通过；Rust 全量 204 通过 + 1 个既有 `bridge::methods` 失败（与本任务无关）。

---

## M2 桌面宿主 ✅

**状态**：✅ 已完成（2026-12-06）
**目标**：一份异环包在两个实例中各登录一次，凭据、数据目录、采集、指标互不覆盖。

**变更文件**

- `rust/lifeboard-core/src/platform/plugin.rs`（trait 接收 `PluginScope`）
- `src-tauri/src/plugins/mod.rs`（`workers` key）
- `src-tauri/src/plugins/invoker.rs`（`write_metrics`、采集入口）
- `src-tauri/src/plugins/context.rs`（凭据/原始记录/查询痕迹/指标读取）
- `src-tauri/src/plugins/session.rs`、Cookie 与数据目录相关文件
- `rust/lifeboard-core/src/services/plugin_auth.rs`、`backfill.rs`、`plugin_header.rs`、`dashboard.rs`
- `rust/lifeboard-core/src/ffi/plugin.rs`、`ffi/mod.rs`
- 命令层（`src-tauri/src/commands/*`）与前端桥参数

**实施要点**

1. 运行槽位、Cookie jar、会话、健康缓存全部按 `PluginScope` 分区。
2. 默认实例沿用旧数据目录，避免老用户插件状态丢失。
3. `collect_now/collect_date` 按实例逐个执行，单实例失败不阻断其他实例。
4. 顶栏卡片/仪表盘 widget 配置增加 `instanceId`。
5. `ctx.pluginId()` 仍返回 manifest id，异环源码零改动。
6. 会话、通知 tag、插件页路由 key 从 `plugin:<id>` 改为含实例；顶栏卡片身份 = `(pluginId, instanceId, widgetId)`，`actionId` 回调按实例路由。
7. 运行时空闲回收的 key 同步改为作用域，避免回收错实例。

**DoD**

- 异环 A/B 两个实例同时在线，签到与指标分别落库。
- 顶栏出现两张「异环·账号名」卡片，点击刷新只刷新对应实例。
- 停用一个实例不影响另一个实例采集。

**验证**

```
cargo test
```

再用现有异环包（0.1.7，两实例）手工验收。

**完成记录（2026-12-06）**

- 核心契约：新增 `PluginScope { plugin_id, instance_id }`（默认实例 `instance_id = ""`，`key() = "插件#实例"`）与 `PluginInstanceInfo`；`PluginHost` 增加默认方法 `instances(plugin_id)`（未实现的端只返回默认实例）。
- 契约改造：`PluginInvoker` / `PluginDetailStore` / `PluginWeb::fetch` / `PluginWidgets` / `PluginSessions` 全部改为接收 `&PluginScope`；`PluginWidgetEntry` 增加 `instance_id` / `instance_label`。
- 桌面运行槽位：`PluginRegistry.workers` 的 key 改为 `scope.key()`；`worker_for(&scope)`、`drop_scope_worker(&scope)`，`drop_worker(plugin_id)` 改为清理该插件全部实例。
- 数据目录：默认实例仍用 `plugins/<pluginId>`，其它实例用 `plugins/<pluginId>/instances/<instanceId>`（`files::plugin_instance_dir`，含非法 id 防护）。
- 隔离分区：会话中心、Cookie 会话、健康缓存全部按 `scope.key()` 分区；`CookieJars::clear(plugin_id)` 清理全部实例，新增 `clear_scope`。
- 指标落库：`HostContext` 的凭据、原始记录、查询痕迹、指标写入/读取均带 `instanceId`；`metric_meta` 保持插件级（指标声明与账号无关）；`source_health` 按 `(sourceType, instanceId)` 写。
- 采集：`plugin.sync` 不传 `instanceId` 时逐个实例采集并汇总，单实例失败不阻断其它实例；传实例时只采集该实例。
- 桥参数：`plugin.sync` / `plugin.auth` / `plugin.detail` / `plugin.detail.raw` / `plugin.action` / `plugin.session.submit` / `http.fetch` / `panel.widget.tree` 支持可选 `instanceId`；页序键按实例区分（默认实例沿用旧键）。
- 顶栏与卡片：`plugin.header.list` 与 `panel.widget.list` 按实例逐个求值，卡片/条目带 `instanceId`、`instanceLabel`；仪表盘插件卡片身份改为 `(pluginId, instanceId, widgetId)`，老配置缺省归入默认实例。
- 顺带修正：`core_host` 测试里过期的 `schemaVersion = 21` 断言改为 22（M0 升版遗留）。
- 验证：`cargo test -p lifeboard-shell` 44 通过 0 失败；`cargo test -p lifeboard-core --lib` 207 通过，仅剩既有失败 `bridge::methods::全部桥方法都已注册且未迁移项明确报错`（92 vs 91，与本任务无关）；新增用例覆盖「每实例各出一张卡片」「同步按实例逐个采集并汇总」「指定实例只采集该实例」。
- 未做（按里程碑留给后续）：安卓宿主（M3）、实例增删/绑定的 UI（M4）。

---

## M3 安卓宿主 ✅

**状态**：✅ 已完成（2026-12-06）
**目标**：安卓端与桌面同构，两个实例各自注册采集源。

**变更文件**

- `app/src/main/java/com/lifeboard/server/plugin/js/JsPluginLoader.kt`
- `app/src/main/java/com/lifeboard/server/plugin/PluginDataSource.kt`
- `app/src/main/java/com/lifeboard/server/platform/AndroidPluginInvoker.kt`
- `app/src/main/java/com/lifeboard/server/source/SourceProviderRegistry.kt`
- `app/src/main/java/com/lifeboard/server/health/SourceHealthChecker.kt`
- `app/src/main/java/com/lifeboard/server/collect/DailyAggregateWorker.kt`
- `app/src/main/java/com/lifeboard/server/plugin/PluginManager.kt`

**实施要点**

1. **provider 身份改为 `(source.key, instanceId)`**，去掉按 `source.key` 去重导致丢源的问题。
2. `PluginDataSource` 每实例一份，`collect` 写入带 `instanceId`。
3. `DailyAggregateWorker`、`SourceHealthChecker` 全链路带实例。
4. `PluginManager.authState(pluginId, instanceId)`。
5. **指标写入收口**：`DailyAggregateWorker.writeMetric` 目前直接拼 `ContentValues` 经 `MetricWriter` 落库，必须补 `instanceId`；同时约定「禁止绕过 `MetricWriter` / `write_metrics` 直写 `metric`」，否则实例维度会静默失效。

**DoD**

- 安卓真机两个账号同时采集，指标不覆盖。
- 一个账号登录失效时，另一个账号健康状态不受影响。

**验证**

```
.\gradlew.bat :app:assembleDebug
```

**完成记录（2026-12-06）**

- 采集源身份：`SourceProviderRegistry.Provider` 增加 `instanceId` / `identity` / `matches()`，注册与 `create` 都按 `(sourceKey, instanceId)` 匹配；`JsPluginLoader.registerProviders` 改为「插件 × 实例 × 指标」逐个登记，去掉按 `sourceKey` 去重。
- 实例枚举：新增 `PluginInstances`，统一「默认账号未落库时兜底、已软删不复活」的规则；`PluginManager.instances(pluginId)` 对外提供。
- 采集与落库：`PluginDataSource` 每实例一份，`SourceRef.Plugin`、`MetricRecord`、`SourceHealth` 全部带 `instanceId`；`DailyAggregateWorker.writeMetric` 补 `COL_INSTANCE_ID`；`LifeBoardContract` 与 `LifeBoardProvider` 的指标/健康列同步补 `instanceId`。
- 凭据与原始记录：`HostPluginContext`（共享层 + 安卓）增加 `instanceId`；凭据槽位、原始条目替换、查询痕迹、指标增量全部带实例；安卓默认账号仍用 `plugins/<id>/data`，其它实例用 `plugins/<id>/instances/<instanceId>/data`。
- 健康度：`SourceHealthChecker.persistPluginHealth` 逐实例探活，上次成功时间按 `(sourceKey, instanceId)` 查询，单个账号登录失效不影响另一个账号。
- 适配层：共享 `PluginInvoker` 与 `PluginManager` 的登录/登出/登录态/详情/顶栏/动作/会话/健康/趋势/手动采集全部增加 `instanceId = ""` 默认参数；`AndroidPluginInvoker` 透传。
- 测试：新增 `SourceProviderRegistryTest` 钉住复合身份（同插件不同账号身份不同、默认账号不会被第二实例认领）。
- 验证：`:shared:desktopTest` 全量通过；`:app:compileDebugKotlin`、`:app:compileDebugUnitTestKotlin`、`:app:testDebugUnitTest --tests *SourceProviderRegistryTest` 通过。`:app:assembleDebug` 在本机仍卡在 `js-engine` 的 CMake/NDK（临时 SDK 无真实 NDK），与本次 Kotlin 改动无关。
- 留给 M4：Rust UniFFI 回调契约仍只传 `pluginId`，安卓 Web UI 走 Rust 桥时默认落在默认实例；M4 做实例选择与绑定时需同步扩展 FFI 与生成的 Kotlin 绑定。

---

## M4 绑定层与 UI

**目标**：用户能添加/重登/删除实例，并把卡片/任务/规则绑定到指定实例。

**变更范围**

- Web：插件详情页实例列表、顶栏卡片、卡片绑定选择器
- 安卓 Compose：插件详情页、卡片编辑
- 绑定数据：`dashboard_card` / `task` / `capture_rule` 的 `instanceId`

**实施要点**

1. 「添加账号」创建新实例并直接进入该实例的登录流程。
2. 登录成功后用 `accountName` 回填实例名，可手动改。
3. 删除实例二次确认，明确提示「历史数据保留」。
4. 卡片标题显示「插件名·账号名」，同名实例追加序号。
5. 状态型指标不做聚合，多实例分别展示。
6. 页序键 `plugin:<id>` 扩展为含实例；通知点击路由到对应实例详情。

**实施记录（2026-12-06）**

- **Web 实例 UI**：插件详情页新增账号条（切换 / 添加 / 改名 / 删除）。「添加账号」创建实例后直接拉起该实例的登录；删除为二次确认并明确「历史数据保留」。当前账号放在 `?instance=` 查询串里，刷新与通知跳转都能直达。
- **登录链路**：`plugins.ts` 的 `startLogin/logout/sync` 支持实例；`plugin.auth` 带 `instanceId`；登录成功后按 `accountName` 调 `plugin.instance.rename` 回填实例名（失败不阻断成功提示）。登录弹窗抽成 `PluginLoginDialog`，插件页与详情页共用。
- **顶栏卡片**：按 `pluginId + cardId + instanceId` 生成稳定 id（默认实例沿用旧格式，升级前的布局不失效）；插件有多个账号时标题显示「插件名·账号名」，同名账号追加序号；点击无动作卡片直达对应实例详情。
- **指标卡绑定**：`panel.card.add/rebind` 携带 `instanceId`；`AddCardDialog`、`RebindMetricDialog`、`PanelGridView` 的已占用判断都按「源 + 实例 + 指标」区分；指标卡标题与指标源分组沿用后端追加的账号名，同名实例在标题里追加 `#序号`。
- **插件卡片（Widget）**：配置 JSON 增加 `instanceId`，卡片树按「插件 + 实例」缓存与轮询；选择器按实例分组列出。
- **插件网页 iframe**：`PluginFrame` 注入 `instanceId`，桥参数统一由宿主覆盖，插件无法冒用别的实例。
- **通知路由**：通知 payload 扩展为 `plugin:<id>#<instanceId>`，安卓 `WebShellActivity` 解析后跳 `/plugins/<id>?instance=...`；通知 id 也带实例，两个账号同 tag 不再互相覆盖。
- **安卓说明**：安卓没有独立的 Compose 插件页，插件页由 `WebShellActivity` 承载 Web UI，所以实例列表/绑定选择器只实现 Web 一份。
- **未接线项**：`task` / `capture_rule` 的 `instanceId` 暂未接 UI —— 当前任务与捕获规则的数据源尚无插件源（`task.rs` 不解析 `PLUGIN_`），界面上没有可达入口；等任务支持插件源后按同一套实例参数补。图表卡的绑定选择器也暂未带实例，本轮只覆盖指标卡。
- **校验**：`cargo test --lib`（210 通过）、`:shared:desktopTest`、`:app:compileDebugKotlin`、Web `check:css-api` + `tsc -b` 全绿。

**DoD**

- 用户可在 UI 完成「添加第二个账号 → 登录 → 看到第二张卡片」全流程。
- 删除实例后卡片显示「源已移除」，历史趋势仍可查。

---

## M5 验收与回归

**DoD（整体）**

- [ ] P0 子任务全部完成，P1 未完成项有明确记录
- [ ] `:shared:desktopTest`、`cargo test`、`js-plugins` 的 `typecheck` 与 `test:plugins` 全绿
- [ ] 21→22 迁移测试覆盖空库、老库、大表三种情况
- [ ] 异环 61 项断言不受影响
- [ ] mihealth / dsh 单实例行为与升级前一致
- [ ] 无临时文件遗留（`git status` 自查）
- [ ] 文档更新：`documents/` 插件契约说明补充实例语义

**验证命令**

```
.\gradlew.bat :shared:desktopTest
cargo test
npm --prefix js-plugins run typecheck
npm --prefix js-plugins run test:plugins
```

**完成记录（2026-12-06，自动化部分）**

- 迁移三场景：空库（v1→22）、老库（v21→22）、大表（v21 预置 2000 条指标→22）全部通过；新增用例 `大表从v21迁到v22时行数不变且值不串`，断言行数、`instanceId` 全为空串、首尾值原样保留。
- 回归：`:shared:desktopTest` 全量通过；Rust `cargo test --lib` 210 通过、`src-tauri` `cargo check` 通过；`js-plugins` 的 `typecheck`、`test:plugins`（dsh 会话 10 项 + mihealth 登录 5 项）、`mock:nte`（62 项断言）、`mock:mihealth`、`mock:dsh` 全部通过；Web `tsc -b` 通过。
- 契约文档：`documents/插件编写指南.md` 新增「4.9 多账号实例」，`documents/宿主API变更记录.md` 新增「插件多账号实例」。
- **待人工验收**：桌面/安卓实机完成「添加第二个账号 → 登录 → 顶栏出现第二张卡片 → 删除二次确认」全流程，以及真实用户库 21→22 升级演练。浏览器调试桥是静态假数据，无法覆盖宿主侧的实例枚举与通知路由，因此这两项不在自动化范围内。
- 已知未接线：`task` / `capture_rule` 无插件源入口；图表卡绑定选择器不带实例（见 M4 记录）。

---

## 风险与回滚

| 风险 | 触发点 | 处置 |
|------|--------|------|
| 迁移中崩溃 | M0 | 迁移单事务；升级前复制数据库文件到固定备份目录，失败即恢复 |
| 旧卡片读不到数据 | M1/M4 | `instanceId=''` 兜底为默认实例，查询加 `OR instanceId=''` 的兼容窗口 |
| 同步写坏旧端 | M0 | 快照版本 +1，旧端直接拒绝并提示升级 |
| 安卓丢采集源 | M3 | provider 身份先改为复合键，再开多实例入口 |
| 安卓绕过仓储直写 metric | M3 | 实例维度静默失效 | 写入收口到 `MetricWriter`，加断言与巡检 |
| 文件超 500 行 | M1/M2 | 按职责拆分，不做机械切分 |

## 批次建议

1. **第一批（可独立验收）**：M0 + M1 + M2，桌面双实例跑通。
2. **第二批**：M3，安卓对齐。
3. **第三批**：M4，UI 与绑定。
4. **收尾**：M5。
