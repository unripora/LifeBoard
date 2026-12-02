# 执行日志：QCBookLog 数据插件接入

> 关联计划：[P_plan.md](./P_plan.md) ｜ 调研：[R1_research.md](./R1_research.md)

## 执行顺序说明

用户要求先删掉用来回滚的 Compose 壳，再进入 QCBookLog 主线。实际执行顺序：

1. M5 删除 Compose（先做）
2. M0 接口确认（穿插进行，不阻塞编译）
3. M1 原生扫码
4. M3 插件骨架 + M4 四块卡片与扫码入库

---

## M5：删除 Compose 回滚壳 ✅

### 入口切换
- `AndroidManifest.xml`：launcher 从 `MainActivity` 改为 `WebShellActivity`（唯一界面入口）。
- 删除 `MainActivity.kt`（Compose 壳）与 `ActiveShell.kt`（运行时壳标记）。
- `AndroidNotifier`：通知点击目标固定为 `WebShellActivity`，不再读 `ui_shell` 偏好。
- `RemoteConnectionService` / `WeakNotifier` / `StrongRemindService` / `DoneReminder`：硬编码的 Activity 名同步改为 `WebShellActivity`。
- 删除 `shared/.../platform/UiShellPreference.kt`；设置页「界面版本」入口、`ui_shell.composeRollback` 能力项（Kotlin/TS/Rust）一并移除。

### 删除的 Compose 文件（66 个）
- `shared/commonMain`：`App.kt`、`PlatformCompose.kt`、8 个 ViewModel、全部 `*Screen.kt` / `*Dialog.kt`、
  `navigation/` 4 个、`ui/theme/` 3 个（`Theme/Palettes/Glass`）、`ui/common/` 3 个、`ui/plugin/` 2 个、
  `panel/chart/ChartRenderer.kt`、`rules/` 5 个、`settings/` 4 个（含 `AppearanceState`）。
- `shared/jvmMain/.../ui/plugin/detail/`：12 个 Compose 渲染文件（`PluginDetailScreen`、`PluginNode*`、
  `ChartRenderers`、`AllDataBlock`、`PluginDetailViewModel`、`DialogDim` 等）。
- `shared/androidMain|desktopMain`：`PngDecoder` / `Base64Decoder` / `DialogDim` 的 actual。
- 测试：`ThemePaletteTest`、`ShortcutTest`、`CartesianSeriesIdentityTest`（依赖 Vico 类型）、
  `ChatAndPickerTest`（测 `groupMessages`）、`WidgetLayoutTest`（测 `cardSpan/chunkBySpan`）、
  `ChartConfigValidationTest`（测 `validateChartConfig`）——被测实现随 Compose 壳一并删除。

### 保留并拆分的内容
- `PluginWidgetsBackend`：删除 `@Composable Render`，只保留数据契约。
- `SharedPluginWidgetsBackend`：删除 `PluginWidgetCard` 与 Compose imports，保留 listWidgets / tree / action / session。
- `PluginDetailInfo`：从 `PluginDetailTypes.kt` 抽回为独立文件（被 `PluginDetailInfoBuilder` 使用）。
- `validateTabName` / `MAX_TAB_NAME_LENGTH`：从 `DashboardViewModel.kt` 迁到 `dashboard/TabNameValidation.kt`。
- `SOURCE_BUCKETS`：从 `TaskEditViewModel.kt` 迁到 `TaskEditService.kt`（同包 service）。
- `TrendRange`：重建为 `trend/TrendRange.kt`（服务层依赖的纯枚举）。

### 依赖清理
- `shared`：移除 compose 插件、`compose.runtime/foundation/material3/ui`、`lifecycle.viewmodel`、Vico。
- `app`：移除 compose 插件、`buildFeatures.compose`、Compose 依赖与 Vico，改为 `activity-ktx`。
- 移除两处为 Vico 传递依赖写的 `composePinnedModules` 版本约束。

---

## M0：接口与能力契约 ✅

- 鉴权：`GET /api/books?t=<8位口令>` 由 `lanAuth` 校验并下发 `HttpOnly` Cookie；插件每个请求都带 `t=`，不依赖 Cookie 状态。
- 白名单：QCBookLog `ALLOWED_PREFIXES` 补充 `/api/reading`、`/api/reading-goals`、`/api/reading-heatmap`（只读聚合接口）。
- 排序：`/api/books/paginated` 支持 `sortBy=timestamp|last_modified|title|pubdate|id`。
- 数据映射：总览用 `/api/books/count` + `/api/reading/stats/summary`；近期添加用 `timestamp DESC`；
  近期阅读在 `paginated` 结果内按 `last_read_date` 本地排序；趋势用 `/api/reading/stats/daily`。

---

## M1：宿主原生扫码 ✅

| 文件 | 说明 |
|---|---|
| `shared/.../platform/BarcodeScanner.kt` | 能力契约 + `BarcodeScanException`（权限/相机错误码） |
| `shared/.../bridge/BridgeContract.kt` | 新增 `barcode.scan` 并列入 IMPLEMENTED |
| `shared/.../bridge/BarcodeBridgeMethods.kt` | 方法实现，未装配时明确报错 |
| `app/.../BarcodeScanActivity.kt` | `DecoratedBarcodeView` + `CaptureManager`，手电筒、连续计数、取消/失败三态 |
| `app/.../AndroidBarcodeScanner.kt` | `suspendCancellableCoroutine` + launcher 桥接 |
| `app/.../BarcodeScannerRegistry.kt` | 进程级注册表，供插件侧取用（界面未就绪时如实报错） |
| `app/.../WebShellActivity.kt` | 注册 `StartActivityForResult`，绑定/解绑注册表 |
| `app/.../platform/AndroidCapabilities.kt` | 新增 `barcode.scan` 能力项（watch `camera`） |
| `src-tauri/src/commands.rs` | 桌面能力表返回 `unavailable` |
| `web/src/bridge/types.ts`、`plugin-iframe/protocol.ts` | DTO、方法联合类型与 iframe 白名单 |

依赖选型：`com.journeyapps:zxing-android-embedded:4.3.0`（成熟实现，内置相机预览与 ZXing 解码），
不自研 CameraX 解码循环。

Rust 核心模式下 `barcode.scan` 暂列入 `KOTLIN_FALLBACK_METHODS`，避免默认 Rust 模式 404。

## M3：插件骨架 ✅

- 目录：`js-plugins/qcbooklog/`（`manifest.json` + `main.js`）。
- 配置槽：`baseUrl`（非敏感）、`passcode`（敏感）。
- 导出：`detailUi` / `onAction` / `fetch` / `health` / `authState` / `login` / `logout`。
- `node _mockhost/smoke.mjs qcbooklog/main.js` 冒烟通过。

## M4：四块卡片与扫码入库 🟡

- 总览（keyValue）、阅读趋势（bar，补 7 天空桶）、近期添加（list + 删除）、近期阅读（list + 删除）。
- 四块都带 `widget`，可添加到主页页签。
- `ctx.barcode.scan` 新增宿主函数：`JsHostFunctions.CONTEXT`、`JsPluginContextBridge`、
  `JsPluginLoader.barcodeProvider`、`ctx.d.ts` 声明、`JsPluginApi.CAPABILITIES`。
- 扫码流程：扫描 → 清理 ISBN → `/api/isbn-work/isbn/:isbn` 补书名作者（失败则用 ISBN 兜底）
  → `POST /api/books` → `refreshUi` 就地刷新；删除走 `DELETE /api/books/:id`。

---

## 验证记录

| 验证 | 结果 |
|---|---|
| `:app:compileDebugKotlin`（Android，M5+M1+M4） | ✅ BUILD SUCCESSFUL |
| `web`：`tsc -b && vite build` | ✅ 类型与构建通过 |
| 插件 mock 冒烟 | ✅ 导出齐全、`detailUi` 可渲染、`fetch` 返回 empty |
| `:shared:desktopTest` | ✅ 528 tests, 0 failed, 1 skipped |
| 真机：插件安装与信任 | ✅ 推送 `qcbooklog.jsplugin` → 列表出现待确认 → 信任后加载成功 |
| 真机：登录与配置 | ✅ 插件列表「登录」弹出两字段表单 → 校验通过 → 「已登录：http://…」 |
| 真机：详情四块卡片 | ✅ 352 本、阅读总览、近 7 天柱状图、近期添加/近期阅读均渲染真实数据 |
| 真机：删除 | ✅ 点「删除」后该书从列表消失 |
| 真机：扫码界面 | ✅ 点「扫码添加」拉起 `BarcodeScanActivity`（相机预览 + 手电筒 + 提示），返回键取消后无报错回到详情 |
| 真机：刷新 | ✅ 点「刷新」重绘，无异常 |
| 真机：真实 ISBN 入库 | 🔵 未执行（需要实物条码；`/api/isbn-work` 在本机未配 Key，会走 ISBN 兜底） |
| PC：插件发现与信任 | ✅ 包放入 `%USERPROFILE%\.lifeboard\js-plugins` → 待确认 → 信任后加载 |
| PC：登录配置 | ✅ 表单提交后「已登录：http://127.0.0.1:17402」，证明 Rust 侧 302+Cookie 换票可用 |
| PC：四块卡片 | ✅ 352 本、趋势图、近期添加 6 条与删除按钮全部渲染 |
| PC：删除 | ✅ 点删除后该书从列表消失 |
| PC：扫码 | 🟡 预期不可用（能力表 `unavailable`），旧前端未渲染 `showMessage`，提示文案未观察到 |


### 真机阶段发现并修掉的问题

1. **鉴权方式与假设不符**：QCBookLog 的 `?t=<口令>` 不是直接返回数据，而是 **302 + Set-Cookie**。
   原实现给每个请求都拼 `t=`，且默认跟随重定向，会被带到前端页面而不是接口。
   改为「先用一次 `followRedirects:false` 的请求换 Cookie，之后全部依赖 CookieJar」，
   并区分 401 时重新换票。
2. **分页接口路径错误**：实际路由是 `GET /api/books?page=…`（`routes/books/index.js`），
   不是 `/api/books/paginated`；后者只存在于旧 `routes/books.js`，当前未被挂载。
3. **没有可用的配置入口**：插件 `login()` 原先只返回一句提示，用户无处填写地址与口令。
   改为标准的 `needInput` 两字段表单（`baseUrl` / `passcode`），提交时先校验再落库到
   `ctx.credentials`，失败原因回到同一表单。

### 真机阶段的观察（非本插件问题）

1. **QCBookLog 书籍总数缓存不失效（已修）**：删除一本后 `GET /api/books/count` 仍返回旧值，
   根因是 `BookRepository._totalBooksCount` 进程级缓存没有 TTL，`invalidateCountCache()` 全项目零调用。
   已改为 `getTotalCount()` 每次直查 `COUNT(*)`（微秒级，收益远大于缓存），
   `invalidateCountCache()` 保留为空实现以兼容旧调用点。
   验证：删除前 350 → 删除后计数与分页 `total` 同时变 349；桌面端 UI 删除后立即 349→348。
2. **强制停止后偶发 `database disk image is malformed`**：连续 `am force-stop` 后启动，
   `panel.list` 报该错；重启一次即恢复，拉出的库 `PRAGMA integrity_check` 为 `ok`。
   判定为测试期间强制停止打断写入的偶发现象，非代码缺陷。
3. 近期阅读为空是因为测试库的 `last_read_date` 全为 null；有阅读记录时会正常出现。
4. **PC 端联调方式已改为 dev 模式**：`scripts/desktop-dev.ps1` 同时起 vite（5173）与 `cargo run`
   （不带 `custom-protocol`，加载 `devUrl`）。验证：页面 `location.href` 为 `http://127.0.0.1:5173/`，
   改前端由 vite 热更新、不用重编 exe；改 Rust 增量编译约 42 秒。
   该脚本已验证可用（含 `-DebugPort` 打开 WebView2 CDP）。
5. **PC 端 `showMessage` 被静默丢弃（已修）**：插件契约返回 `{type:'showMessage',text}`，
   Kotlin 侧 `JsTypeConverter.toActionResult` 有解析，Rust 侧 `invoker.action()` 只读 `message` 字段，
   于是「当前平台不支持扫码」这类提示在桌面端永远不显示。已让 Rust 同时识别两种形状
   （`showMessage.text` 与旧 `message`），`refreshUi` 仍由前端重拉 `detailUi`，行为与 Kotlin 一致。
   验证：桌面端点击「扫码添加」出现「当前平台不支持扫码，请改用网页端添加书籍」。


### 回归中顺带修掉的既有问题

1. **`ctx.d.ts` 扫码声明的方式**：`barcode` 原先写成内联对象，函数契约测试只识别
   `interface XxxApi` 形式，导致「宿主有、声明查不到」。改为独立 `BarcodeApi` 接口
   （`PluginCtx.barcode: BarcodeApi`），并在测试的接口映射里登记 `BarcodeApi → ctx.barcode`。
2. **`app.task.cancel` 在 Kotlin 桥缺失**：协议与 Rust 侧都已实现，Kotlin 兜底路径没有处理器，
   `ui_core=kotlin` 时取消按钮会 404。给 `TaskCenter` 增加 `launch` 任务的协程登记与
   `cancel(id)`（只置取消，任务在下一个挂起点退出），并在 `TaskBridgeMethods` 注册该方法。
3. **按钮 actionId 非法时的行为对齐**：解析器已按 `ButtonNode` 文档「保留按钮、画成禁用态」
   实现，但 `JsPayloadLimitTest` 两条断言仍要求退化为 `UnsupportedNode`；按契约更新断言。
4. **`SchemaMatchesRoomV18Test` 语法残缺**：期望表 / 索引清单已补 `remote_profile`、
   `remote_session_cache`，但文件末尾的 `mapOf` 少了收尾 `)`，补回后通过。

## 已知取舍

1. M2（tab 内分页）后置：四张卡片单页足够，分页会引入 DTO 与存储改造，收益不足。
2. 扫码失败的错误码通过错误消息前缀（`PERMISSION_DENIED:` / `CAMERA_UNAVAILABLE:`）传递，
   前端按前缀区分「去授权」与「重试」。
3. 近期阅读依赖 `last_read_date` 字段，若无该字段则回落到接口默认排序。
4. 后端地址为用户填写，`httpAllowlist` 只作用于 iframe 的 `http.fetch`；QuickJS `ctx.http` 不受该白名单限制，
   因此局域网 IP 无需手工加白。
5. 删除是「一下即删」，插件节点协议没有二次确认能力；协议若后续提供确认语义再补。
