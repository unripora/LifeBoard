# R1 调研：QCBookLog 接入可行性

> 调研时间：2026-12-01
> 调研对象：`d:\anz\project\qcbooklog`（Vue3 + Express + better-sqlite3）、LifeBoard 现有插件/面板/壳能力

## 一、调研范围与方法

- 读 QCBookLog 的源码结构、路由、构建产物、依赖、后端接口与部署配置
- 读 LifeBoard 的插件 UI 协议、节点渲染、网络代理、Android 壳、面板模型、Compose 残留
- 只做静态代码分析，不启动双方服务

## 二、QCBookLog 事实

### 2.1 技术栈与部署

| 项 | 事实 |
|---|---|
| 前端 | Vue 3 + Vite + Pinia + vue-router |
| 后端 | Express + better-sqlite3，`server/routes` 30+ 路由文件 |
| 部署 | Docker Compose：前端 Nginx + backend + 可选书源 |
| 路径 | `vite.config.ts` 中 `base: '/'`，绝对根路径 |
| 接口 | 全部同源 `/api/*`，含豆瓣封面、OSS、探数等代理 |
| 鉴权 | `server/utils/lanAuth.js`，局域网访问需凭证 |

### 2.2 前端规模

| 项 | 数值 |
|---|---|
| `src/` 文件 | 约 200+ |
| 路由页面 | 32 个（`src/router/index.ts`） |
| 构建产物 | `dist` 7.89MB / 124 文件 |
| 最大单 JS | `index` 1.09MB、`exceljs` 918KB、`Edit` 469KB |
| 大页面 | `Book/Edit.vue` 77.5KB、`Import` 74.3KB、`DoulistBooksPanel` 68.2KB、`ThirdPartySettings` 60.4KB |
| 重依赖 | Milkdown 富文本、echarts、tesseract.js（OCR/WASM）、@zxing、exceljs、jspdf、html2canvas |

### 2.3 后端接口（与本任务相关）

以 `server/routes/books.js` 为例：

- `GET /`、`GET /paginated`、`GET /count`、`GET /search`
- `GET /:id`、`GET /:id/tags`、`GET /:id/reading-state`
- `PUT /:id/reading-state`、`PUT /:id/reading-progress`
- `POST /`、`PUT /:id`、`DELETE /:id`
- `POST /:id/cover`、`DELETE /:id/cover`

其余域：`bookmarks`、`reviews`、`readingTracking`、`readingGoals`、`readingHeatmap`、`tags`、`groups`、`doulist`、`wishlist`、`activities`、`annualSummary`。

### 2.4 与宿主耦合点

1. **同源假设**：前端所有请求走相对 `/api`，离开原 origin 必须改造基址。
2. **绝对路径**：`base: '/'`，无法直接放进子路径托管。
3. **浏览器能力**：摄像头（@zxing）、OCR worker（tesseract）、文件下载（jspdf/exceljs）。
4. **登录态**：依赖 Cookie/凭证，跨 origin 或沙箱 iframe 会丢失。

## 三、LifeBoard 宿主现状

### 3.1 插件 UI 路径

| 路径 | 实现 | 说明 |
|---|---|---|
| 节点协议 | `web/src/plugin-node/NodeView.tsx` | 声明式节点树，宿主原生渲染 |
| 自绘网页 | `web/src/plugin-iframe/PluginFrame.tsx` | iframe + `sandbox="allow-scripts"`，不透明 origin |
| 指标卡片 | `PluginCardDto` + metrics | 只展示数字/趋势 |

节点协议是纯数据驱动的：插件在 QuickJS 里返回节点树，**不接触 DOM、不接触摄像头**。

### 3.2 节点能力清单

- 布局：`column / row / grid / spacer / divider / collapsible / sheet / when`
- 内容：`text / status / chart / image / progress / code / list / table / keyValue`
- 交互：`button / input / select / toggle / slider / question / chat / picker`

图表仅四种（`PluginChartSpecDto`）：`line / bar / ring / stage`，SVG 自绘，**不是 echarts**。

### 3.3 网络能力

- 插件通过 `http.fetch` 出网，受 manifest `httpAllowlist` 约束（`SharedPluginWebBackend`）
- 宿主用 OkHttp 发请求，**不受浏览器 CORS 限制**
- 每插件独立 CookieJar，登录态互不串
- 支持白名单覆盖、重定向逐跳校验、CA 钉扎

### 3.4 摄像头 / 扫码

- `app/src` 中无 `CAMERA` 权限、无 `onPermissionRequest`、无 `getUserMedia`
- `shared` 中无 `barcode / scan` 能力
- 结论：**完全空白**

### 3.5 Tab 模型

- `PanelTabDto`：`tabId / name / order / isBuiltin / enabled / route`
- `PanelCardDto`：`cardId / type / tabId / order / sourceKey / metricKey / configJson / enabled`
- 一个 tab 对应一个面板页，无二级页面概念
- 前端 `Shell.tsx` 直接 `NavItem` 映射路由

### 3.6 Compose 残留

| 项 | 数值 |
|---|---|
| 含 `@Composable` 的文件 | 47 个 |
| 总行数 | 约 14,860 |
| `shared` 分布 | 46 文件 / 14,024 行 |
| `app` | `MainActivity.kt` 882 行 |
| 包分布 | `detail` 15、`rules` 5、`panel` 3、`settings` 3、其余 15 个包各 1-2 |
| 默认壳 | `ui_shell = web` |
| 回滚能力 | Android `ui_shell.composeRollback = available`；桌面 `unavailable` |
| 构建依赖 | `compose.*`、Vico（`vico.compose`）仍在 `app` 与 `shared` 的 `build.gradle.kts` |

结论：Compose 不是"9 个文件的 UI 小目录"，而是**横跨全部业务模块的第二套 UI**。

## 四、可行性矩阵

| QCBookLog 功能 | 可行性 | 说明 |
|---|---|---|
| 总览数字 | ✅ | `status` / `keyValue` |
| 阅读趋势 | ✅ | `chart: line` / `bar` |
| 阅读目标 | ✅ | `chart: ring` / `progress` |
| 在读书单 | ✅ | `list` + `progress` |
| 近期添加 | ✅ | `list` + `button`（删除） |
| 书籍列表/搜索 | ✅ | `list` / `table` + `input` |
| 书籍详情（只读） | ✅ | `keyValue` + `image` + `text` |
| 标签/分组统计 | ✅ | `table` / `chart` |
| 更新阅读进度 | ✅ | `input` + `button` |
| 书籍编辑（全字段） | ⚠️ 降级 | 只做常用字段子集 |
| 书摘编辑 | ⚠️ 降级 | 纯文本，无 Milkdown |
| 热力图 | ⚠️ 降级 | 表格或柱状，无原版交互 |
| 饼图/词云 | ⚠️ 降级 | 表格或柱状 |
| 年度报告 | ⚠️ 降级 | 只展示数据，无滚动动画/LLM |
| ISBN 扫码 | ❌ 需宿主 | 原生能力，非插件可实现 |
| OCR 识别 | ❌ | tesseract worker |
| 批量导入导出 | ❌ | 文件系统 + 重依赖 |
| 书架/装帧视觉 | ❌ | 强自定义视觉 |
| 豆列爬取 / Git 同步 / 备份 | ❌ | 后端专属 |

## 五、硬约束

1. 插件包解压后 ≤ 16MB（`src-tauri/src/platform/files.rs`）
2. 插件网页内联后 ≤ 1.5MB（`SharedPluginWebBackend.MAX_PAGE_BYTES`）
3. 沙箱 iframe 无 Cookie / localStorage / IndexedDB
4. 节点图表只有 `line / bar / ring / stage`
5. `image` 节点只接受 `dataUri`
6. 节点协议插件无 DOM、无摄像头

## 六、待确认（M0 已逐条回填）

1. **lanAuth 凭证**：`lanAuth.js` 用 8 位口令换取 `HttpOnly` Cookie `qc_lan_token`。
   - 方式 A：`GET /api/books?t=<口令>`（白名单路径）在中间件里校验口令并 `Set-Cookie`，随后 302 到 `/`。
   - 方式 B：`GET /?t=<口令>` 同理。
   - 宿主 `http.fetch` 每个插件独立 CookieJar，跳转与 Cookie 都会保存在同一实例里，因此插件只需在首次请求带 `?t=`，后续请求自动带 Cookie。
   - **结论**：插件配置里保存「后端地址 + 口令」，口令不写日志、不回显。
2. **网络可达性**：不做硬编码。插件配置项 `baseUrl`（如 `http://192.168.1.10:3000`），
   手机与后端需在同一局域网或可路由网段；不可达时按「连接失败 + 重试」呈现，不白屏。
3. **近期添加排序**：`/api/books/paginated?page=1&pageSize=N&sortBy=timestamp&sortOrder=DESC`
   已支持（可用排序字段：`last_modified`、`timestamp`、`title`、`pubdate`、`id`）。
   - 「近期添加」用 `timestamp DESC`；「近期阅读」用书籍扩展字段 `last_read_date` 在返回集合内本地排序（接口无该排序字段）。
4. **Compose 删除后的图表模型**：
   - `ChartRenderer.kt` 已随 Compose 壳删除；
   - `ChartRenderModel.kt` 被 `ChartCardService`（Web 图表卡）使用，**保留**；
   - `ChartModels.kt` 被 `DashboardCards` / `ChartConfigCodec` 使用，**保留**。
5. **桌面端 `ui_shell` 依赖**：已随 Compose 回滚壳一并删除（Kotlin `UiShellPreference`、
   `ui_shell.composeRollback` 能力、Web 设置页入口、Rust 能力表条目），无残留。

### 补充结论：手机端接口白名单

`lanAuth.js` 的 `ALLOWED_PREFIXES` 原本只放行 books/bookmarks/readingstatus/health/version
与书源查询，阅读统计接口（`/api/reading`、`/api/reading-goals`、`/api/reading-heatmap`）
会被 404。已在 QCBookLog 侧补入这三条前缀（只读聚合接口，不改行为），作为插件取趋势与
目标的前提。

### 补充结论：可用数据接口

| 卡片 | 接口 |
|---|---|
| 总览数字 | `GET /api/books/count` + `GET /api/reading/stats/summary?readerId=0` |
| 近期添加 | `GET /api/books/paginated?sortBy=timestamp&sortOrder=DESC&pageSize=8` |
| 近期阅读 | `GET /api/books/paginated?pageSize=50` 后按 `last_read_date` 本地排序取前 8 |
| 阅读趋势 | `GET /api/reading/stats/daily?readerId=0&startDate=…&endDate=…` |
| 扫码入库 | `POST /api/books`（表单/JSON 字段以 `books.js` 的 `POST /` 为准） |
