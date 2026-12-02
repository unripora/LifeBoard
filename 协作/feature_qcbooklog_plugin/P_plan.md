# P 规划：QCBookLog 数据插件接入

> 依赖链：M0 →（M1、M2 可并行）→ M3 → M4 → M5 → M6

## M0 能力契约与接口确认 ✅

**目标**：把不确定项全部钉死，避免执行期返工。

| 项 | 确认内容 |
|---|---|
| 鉴权 | QCBookLog `lanAuth` 的凭证形式（token / Cookie / header） |
| 网络 | 手机到后端是否可达；局域网 IP 或域名 |
| 排序 | `GET /api/books/paginated` 是否支持按创建时间倒序 |
| 权限声明 | manifest 用 `requires` 还是新增 `permissions` 字段 |
| 节点能力 | `list` 行内 `button`、`sheet` 嵌套的实测行为 |
| Compose 引用 | `ChartModels` 等模型是否仅被 Compose 使用 |

**落点**：`协作/feature_qcbooklog_plugin/R1_research.md` 的「待确认」逐条回填。

**DoD**：6 项全部有结论；若某项阻塞，明确降级方案。

## M1 宿主原生扫码 ✅

**目标**：插件可拿到 ISBN。

| 文件 | 改动 |
|---|---|
| `app/src/main/AndroidManifest.xml` | 加 `CAMERA` 权限 |
| `app/src/main/java/com/lifeboard/app/BarcodeScanActivity.kt` | 新增：CameraX 预览 + ZXing 解码 + 手电筒 + 连续模式 |
| `shared/src/commonMain/.../bridge/` | 新增 `barcode.scan` 契约 |
| `app/.../WebShellActivity.kt` | 桥方法接线 + `ActivityResultLauncher` |
| `app/.../platform/AndroidCapabilities.kt` | 新增 `barcode.scan` 能力项 |
| `src-tauri/src/commands.rs` | 桌面返回 `unavailable` |
| `app/build.gradle.kts` | 加 CameraX + `zxing-android-embedded` |

**DoD**：
- 真机扫码返回 EAN-13
- 拒绝权限时返回明确错误
- 取消返回 `null`
- 连续模式可连续出码

**依赖**：M0 的权限声明结论。

## M2 tab 内分页（Web）🚫 后置

**目标**：单 tab 可左右滑动换页。

| 文件 | 改动 |
|---|---|
| `shared/.../service/ApplicationDtos.kt` | `PanelCardDto` 加 `pageIndex`；`PanelTabDto` 加 `pageCount` |
| `shared/.../panel/`（存储层） | 卡片增删改排序带 `pageIndex` |
| `web/src/bridge/types.ts` | 同步 DTO |
| `web/src/pages/PanelPage.tsx` | 内容区 scroll-snap + dots |
| `web/src/store/panels.ts` | 页级排序、删除回落 |
| `web/src/**/css` | 分页容器与指示器样式 |
| `web/src/shell/TabManagerDialog.tsx` | 页管理入口（新建/删除页） |

**DoD**：
- 窄屏可滑动换页，宽屏不启用
- 图表/表格内横滑不触发翻页
- 刷新后页码保持
- 删页后卡片回落第 0 页

**依赖**：M0 的节点行为确认。可与 M1 并行。

## M3 插件骨架 ✅

**目标**：插件能安装、能取数、能渲染空壳。

| 项 | 内容 |
|---|---|
| manifest | `id`、`name`、`httpAllowlist`、`lifecycle`、`requires` |
| `main.js` | 读取配置（后端地址/凭证）→ `http.fetch` → 返回节点树 |
| 数据层 | 总览接口封装、错误映射（401/超时/不可达） |
| 配置 | 首次使用引导：填后端地址与凭证 |

**DoD**：
- 安装后能拉到真实数据
- 后端不可达时显示可读错误，不白屏
- 凭证不落日志

**依赖**：M0 鉴权结论、M1（扫码入口可先占位）。

## M4 四块卡片与扫码入库 🟡

**目标**：交付可用闭环。

| 卡片 | 节点 | 动作 |
|---|---|---|
| 总览数字 | `status` / `keyValue` | 无 |
| 近期添加 | `list` + `button` | 删除（二次确认） |
| 近期阅读 | `list` + `progress` | 打开只读详情 |
| 阅读趋势 | `chart: line` / `bar` | 无 |

**扫码入库**：
```
barcode.scan → ISBN → http.fetch 书源 → 候选 list
  → 选择 → POST /api/books → 刷新近期添加 + status 回执
```

**DoD**：
- 扫码 → 入库全链路通
- 近期添加即时刷新
- 删除有二次确认
- 图表只用宿主支持的四种

**依赖**：M1、M3。

## M5 删除 Compose 残留 ✅

**目标**：Web 单轨，消除第二套 UI。

**前置**：
1. M2 完成且回归通过（分页只在 Web 实现，删除后无缺口）
2. 工作区未提交改动先处理（当前 60+ 文件为 `M`，其中 `ChartRenderers.kt` 属 Compose，有未提交修改）
3. 打 tag `pre-remove-compose` 并推送，作为整体恢复基线

| 步骤 | 内容 | 验证 |
|---|---|---|
| 1 | 摘 `ui_shell` 分支，Android 强制 Web | 启动即进 Web 壳 |
| 2 | 删除 `app/MainActivity.kt` 的 Composable（882 行） | 构建通过 |
| 3 | 按包删除 `shared` 46 个文件（detail/rules/panel/settings/...） | 每包一次构建 |
| 4 | 清理 `build.gradle.kts`：compose、Vico | 依赖树无 compose |
| 5 | 删除 `ui_shell.composeRollback` 能力与设置入口 | 设置页无回滚项 |
| 6 | 确认保留的纯数据模型 | 节点渲染不受影响 |

**DoD**：
- `grep -r "@Composable"` 结果为 0（或仅保留必要项并说明）
- 全量构建通过
- 真机冷启动、插件页、面板页、设置页正常
- 安装包体积下降

**风险**：1.49 万行跨 20 个包，可能有隐藏引用；必须分步删除、逐步构建。

## M6 回归与 R2 🟡

- ✅ Android 编译、Web 构建、插件冒烟、`:shared:desktopTest`（528 全绿）
- 🔵 真机扫码、真机连 QCBookLog、安装包体积与冷启动 —— 需设备
- 🔵 `R2_review.md` 待真机结果后落盘

- 扫码回归：ISBN、取消、拒绝权限、连续模式
- 分页回归：窄屏/宽屏、手势仲裁、刷新保持
- 插件回归：安装、信任、取数、错误态、卸载
- Compose 删除回归：冷启动、全部页签、插件详情、通知点击
- 性能：安装包体积、冷启动时间、内存
- 产出 `R2_review.md`

## 顺序与可并行性

```
M0 ──┬─→ M1 ──┐
     └─→ M2 ──┴─→ M3 ─→ M4 ─→ M5 ─→ M6
```

M1 与 M2 无依赖，可并行；M5 必须在 M2 验收后。

## 明确不做

- 站点承载 / 外部网址
- 书架、批量导入导出、OCR、装帧视觉
- 年度报告动画、LLM 生成
- 跨页拖拽、Compose 端分页
- 沉浸式 Surface

## 回滚

| 阶段 | 回滚方式 |
|---|---|
| M1 扫码 | 移除 Activity 与桥方法，能力项改 unavailable |
| M2 分页 | `pageIndex` 默认 0，前端可关分页样式 |
| M3/M4 插件 | 卸载插件即可，不影响宿主 |
| M5 删除 Compose | 分支级回滚（整包 revert），需在独立提交中完成 |
