# 任务：QCBookLog 数据插件接入

> **类型**：feature
> **优先级**：P1
> **负责人**：AreaSongWcc
> **状态**：🟡 进行中（R1/I/P 完成，待批准执行）
> **开始时间**：2026-12-01
> **预计完成**：待 P 阶段确认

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
| 整体进度 | 🟡 10% | 6 个里程碑，R1/I/P 完成 |
| 当前阶段 | P 规划完成 | 等待批准进入 E |
| 当前文档 | [P_plan.md](./P_plan.md) | 点击跳转 |

| 阶段 | 状态 | 文档链接 |
|------|------|----------|
| R1 调研 | ✅ | [R1_research.md](./R1_research.md) |
| I 设计 | ✅ | [I_solutions.md](./I_solutions.md) |
| P 规划 | ✅ | [P_plan.md](./P_plan.md) |
| E 执行 | 🔵 | 待创建 |
| R2 验收 | 🔵 | - |

## 📋 子任务概览

| ID | 任务名称 | 状态 | 优先级 | 文档 |
|----|---------|------|--------|------|
| M0 | 能力契约与接口确认 | 🔵 | P0 | [P_plan.md#m0](./P_plan.md#m0-能力契约与接口确认) |
| M1 | 宿主原生扫码（Android） | 🔵 | P0 | [P_plan.md#m1](./P_plan.md#m1-宿主原生扫码) |
| M2 | 宿主 tab 内分页（Web） | 🔵 | P1 | [P_plan.md#m2](./P_plan.md#m2-tab-内分页) |
| M3 | QCBookLog 插件骨架 | 🔵 | P0 | [P_plan.md#m3](./P_plan.md#m3-插件骨架) |
| M4 | 四块数据卡片与扫码入库 | 🔵 | P0 | [P_plan.md#m4](./P_plan.md#m4-四块卡片) |
| M5 | 删除 Compose 残留 | 🔵 | P1 | [P_plan.md#m5](./P_plan.md#m5-删除-compose-残留) |
| M6 | 回归验收与 R2 | 🔵 | P0 | [P_plan.md#m6](./P_plan.md#m6-回归与-r2) |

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
| 12-01 | ✅ R1/I/P 完成 | 调研、方案、计划落盘，等待批准 |
| 12-01 | 🟡 开始任务 | 登记到 MasterPlan 进行中 |
