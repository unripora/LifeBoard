# 任务：QCBookLog 数据插件接入

> **类型**：feature
> **优先级**：P1
> **负责人**：AreaSongWcc
> **状态**：🟡 进行中（E 执行）
> **开始时间**：2026-12-01
> **预计完成**：待 R2 确认

## 🎯 目标

把 QCBookLog（Vue3 + Express + SQLite）接入 LifeBoard，但**不移植它的前端**：

- 宿主新增两项能力：**原生扫码**（Android）、**tab 内分页**（Web）
- QCBookLog 以**节点协议插件**形态接入，通过 `http.fetch` 读取其后端数据
- 插件只做四块：总览数字、近期添加、近期阅读、阅读趋势
- **不做书架**（完整管理页交给原站点）
- 收尾删除 Compose 残留，确认 Web 单轨

关联：
- 沉浸式 Surface（Folia 用，非本任务）：[feature_immersive_web_surface](../feature_immersive_web_surface/index.md)
- 已完成的多端统一（Compose → Web）：[refactor_unified_web_rust_core](../../docs/tasks/refactor_unified_web_rust_core/index.md)
- 插件能力扩展：[feature_plugin_capabilities](../../docs/tasks/feature_plugin_capabilities/index.md)

## 📊 进度仪表盘

| 维度 | 状态 | 详情 |
|------|------|------|
| 整体进度 | 🟡 92% | 安卓真机 + PC 桌面端主流程均通过；扫码仅安卓，PC 按要求降级 |
| 当前阶段 | E 收尾 | 剩真实 ISBN 扫码入库与最新前端构建下的提示回归 |
| 当前文档 | [E_execution.md](./E_execution.md) | 点击跳转 |

| 阶段 | 状态 | 文档链接 |
|------|------|----------|
| R1 调研 | ✅ | [R1_research.md](./R1_research.md) |
| I 设计 | ✅ | [I_solutions.md](./I_solutions.md) |
| P 规划 | ✅ | [P_plan.md](./P_plan.md) |
| E 执行 | 🟡 | [P_plan.md](./P_plan.md) |
| R2 验收 | 🔵 | - |

## 📋 子任务概览

| ID | 任务名称 | 状态 | 优先级 | 文档 |
|----|---------|------|--------|------|
| M0 | 能力契约与接口确认 | ✅ | P0 | [R1_research.md#六](./R1_research.md) |
| M1 | 宿主原生扫码（Android） | ✅ | P0 | [P_plan.md#m1](./P_plan.md#m1-宿主原生扫码) |
| M2 | 宿主 tab 内分页（Web） | 🚫 后置 | P1 | 与图书卡片无强依赖，本期不做 |
| M3 | QCBookLog 插件骨架 | ✅ | P0 | `js-plugins/qcbooklog/` |
| M4 | 四块数据卡片与扫码入库 | ✅ | P0 | 真机验证通过（扫码界面 + 删除 + 刷新） |
| M5 | 删除 Compose 残留 | ✅ | P1 | 入口切 WebShellActivity，shared 66 个 Compose 文件删除 |
| M6 | 回归验收与 R2 | 🟡 | P0 | 自动化全绿；真机主流程通过，剩真实 ISBN 入库 |

## 📝 关键决策

1. **插件形态，节点协议**：不搬 Vue 代码。QCBookLog 前端 32 个路由、dist 7.89MB、含 Milkdown/echarts/OCR/ZXing，重写不现实。
2. **不做书架**：完整书籍管理（浏览、筛选、批量编辑）使用频率不固定且重，交给原站点。
3. **四块卡片**：总览数字、近期添加、近期阅读、阅读趋势。扫码入库后必须即时回执。
4. **图表限定**：宿主节点图表只有 `line / bar / ring / stage`，饼图/热力图/词云降级为表格或柱状。
5. **扫码原生**：Android 用 CameraX + ZXing Android Embedded，不用 ML Kit（依赖 GMS，国内设备不可靠）。
6. **分页只做 Web**：Compose 回滚壳不承载面板，不跟进。
7. **删除 Compose**：47 个文件、约 1.49 万行，横跨 20 个包，独立里程碑。
8. **不做站点承载/外部网址**：LifeBoard 定位是数据集成 + 提醒，不是浏览器。

## 🚨 风险与问题

| 风险 | 影响 | 应对 |
|------|------|------|
| QCBookLog 后端鉴权（lanAuth） | 插件拉不到数据 | M0 确认 token 方式，manifest 配置 |
| 手机与后端不在同一网络 | `http.fetch` 不可达 | 明确局域网/公网前提 |
| 封面图只支持 dataUri | 列表无封面或流量高 | 先做首字占位，封面后置 |
| 删除 Compose 波及 20 个包 | 编译/测试大面积红 | 分步删除，每步全量构建 |
| 节点图表能力有限 | 图表与原站有差距 | 明确降级清单，不承诺 1:1 |

## 📈 变更日志

| 时间 | 操作 | 说明 |
|------|------|------|
| 12-02 | ✅ 修 PC 端提示丢失 | Rust `invoker.action()` 兼容 `showMessage.text`，桌面端扫码降级提示可见 |
| 12-02 | ✅ 桌面 dev 流程已验证 | `scripts/desktop-dev.ps1`：页面走 5173、改前端免重编、改 Rust 增量 42s |
| 12-02 | ✅ 修 QCBookLog 计数缓存 | `BookRepository.getTotalCount()` 改为直查；删除后计数与分页 total 立即同步 |
| 12-02 | ✅ PC 端主流程通过 | 信任、登录（Rust 302+Cookie）、四块卡片、删除均验证；扫码按能力表降级 |
| 12-02 | 🟡 真机主流程通过 | 安装/信任、登录配置、四块卡片、删除、扫码界面、刷新全部验证 |
| 12-02 | ✅ 真机修三处 | 口令换 Cookie（302）、分页接口改 `/api/books`、补 `needInput` 登录表单 |
| 12-01 | ✅ 自动化回归全绿 | `:app:compileDebugKotlin`、`web build`、插件冒烟、`:shared:desktopTest` 528 全通过 |
| 12-01 | 🟡 M6 进行中 | 顺带修 `ctx.d.ts` 扫码声明、Kotlin 侧 `app.task.cancel`、按钮降级断言与 v18 结构测试残缺 |
| 12-01 | ✅ M5 完成 | 入口改为 WebShellActivity，删除 shared 66 个 Compose 文件与 8 个 ViewModel，移除 compose/vico 依赖 |
| 12-01 | ✅ M1 完成 | `barcode.scan` 桥 + BarcodeScanActivity（zxing-android-embedded）+ 能力项，Android 编译通过 |
| 12-01 | ✅ M3 完成 | `js-plugins/qcbooklog/` 插件包，mock 宿主冒烟通过 |
| 12-01 | 🟡 M4 代码完成 | 四块卡片 + `ctx.barcode.scan` + 扫码入库/删除，待真机验证 |
| 12-01 | 🚫 M2 后置 | 图书卡片不需要分页，避免为单一场景加复杂度 |
| 12-01 | ✅ R1/I/P 完成 | 调研、方案、计划落盘 |
