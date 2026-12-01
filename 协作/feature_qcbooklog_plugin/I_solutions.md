# I 设计：QCBookLog 接入方案

> 结论先行：**节点协议插件 + 宿主原生扫码 + Web 端 tab 分页**，删除 Compose 收尾。

## 一、接入方式对比

| 方案 | 做法 | 成本 | 结果 |
|---|---|---|---|
| A. 重写前端 | 用节点协议复刻 32 个页面 | 极高 | 不现实 |
| B. 插件内嵌整站 | dist 打进插件，本地 origin 托管 | 高 | base `/`、`/api` 同源、1.5MB 内联上限、OCR/下载都需改造 |
| C. 站点承载 | 宿主打开已部署 URL | 中 | 违背"数据集成 + 提醒"定位，等于浏览器 |
| **D. 数据插件** | `http.fetch` 读接口，节点渲染 | 低 | **采用** |

选 D 的理由：节点协议插件拿的是结构化 JSON，能进面板、指标卡、提醒；A/B 是像素级搬运，C 是黑盒。

## 二、插件结构：四块卡片

```
QCBookLog 插件
├─ 总览数字        status + keyValue
├─ 近期添加        list + button（删除）
├─ 近期阅读        list + progress
└─ 阅读趋势        chart: line / bar
```

### 2.1 总览数字

| 项 | 节点 | 数据 |
|---|---|---|
| 今日阅读 | `status` | reading tracking 当日汇总 |
| 本周 / 本月 | `status` | 周期汇总 |
| 年度目标 | `progress` 或 `chart: ring` | reading goals |

### 2.2 近期添加（扫码回执）

- `list`，每行：书名、作者、添加时间
- 行内 `button`：删除（`DELETE /api/books/:id`）
- 扫码成功后：**就地刷新此卡** + 一条 `status` 提示

### 2.3 近期阅读

- `list` + 行内 `progress`
- 点击行触发 `plugin.action` → 打开只读详情（`sheet` + `keyValue`）

### 2.4 阅读趋势

- `chart: line`（按天/周）或 `bar`（按书/标签排行）
- 只用宿主支持的四种图表；饼图、词云、热力图降级为 `table`

## 三、扫码方案

### 3.1 契约

```
barcode.scan({ formats?: string[] }) -> { value: string, format: string } | null
```

- 插件：`await lifeboard.call('barcode.scan', { formats: ['ean13'] })`
- `null` = 用户取消
- `continuous: true` 可选，支持批量扫描

### 3.2 实现选型

| 方案 | 结论 |
|---|---|
| ML Kit Barcode | ❌ 依赖 Google Play Services |
| **CameraX + ZXing Android Embedded** | ✅ 离线、Apache-2.0、支持 EAN-13 |
| zxing-cpp | ✅ 备选，集成更重 |

### 3.3 Android 落地

1. `AndroidManifest.xml` 加 `CAMERA` 权限
2. 新增 `BarcodeScanActivity`：CameraX 预览 + ZXing 解码 + 手电筒 + 连续模式
3. 桥方法 `barcode.scan` 走 `ActivityResultLauncher` 拉起扫码页
4. 运行时权限：拒绝时返回明确错误，不静默失败
5. 桌面端先返回 `unavailable`，能力列表如实标注

### 3.4 扫码入库链路

```
barcode.scan → ISBN
  → http.fetch  (QCBookLog 书源：/api/isbn-work、/api/douban)
  → 候选列表 (list + button)
  → POST /api/books
  → 近期添加刷新 + status 回执
```

扫码是客户端能力，查书是服务端能力，插件只做编排。

## 四、tab 内分页（仅 Web）

### 4.1 数据模型

| 改动 | 内容 |
|---|---|
| `PanelCardDto` | 新增 `pageIndex: Int = 0` |
| `PanelTabDto` | 新增 `pageCount: Int = 1`（由卡片最大 pageIndex 推导，可只读） |

不新建 Page 实体，避免引入第三层导航。

### 4.2 前端交互

- 内容区 `scroll-snap-type: x mandatory`，每页 `scroll-snap-align: start`
- 底部 dots 指示器，点击可跳页
- 手势仲裁：图表、表格、日历等横向滚动组件标 `data-hscroll`，在其中不触发翻页
- 不新增路由，仍为 `/panel/:tabId`

### 4.3 边界

- 只在**窄屏**启用左右滑动；宽屏用网格 + 纵向滚动
- 页数上限建议 5，超出提示改用多 tab
- 删除页时，卡片回落到第 0 页

### 4.4 不做的部分

- Compose 端不实现分页（删除 Compose 后无此需求）
- 不做跨页拖拽（首版只支持页内排序）

## 五、删除 Compose 残留

### 5.1 删除范围

| 层 | 内容 | 规模 |
|---|---|---|
| `app` | `MainActivity.kt` 的 Compose 分支与全部 Composable | 882 行 |
| `shared` | 46 个含 `@Composable` 的文件 | 14,024 行 |
| 构建 | `compose.*` 插件/依赖、Vico（确认无其他用途） | `app` + `shared` 的 `build.gradle.kts` |
| 能力 | `ui_shell.composeRollback` | 前后端各一处 |
| 设置 | `ui_shell` 偏好与设置页入口 | `SettingsPage.tsx` |
| 文档 | 相关任务文档标记 | 不改历史文档，只更新现状 |

### 5.2 保留

- 纯数据模型（`ChartModels`、`ChartRenderModel` 等）逐个判断：被节点协议/后端使用的保留
- `MainActivity` 改为纯跳转：启动即进 `WebShellActivity`
- `PluginNode` 契约保留（Web 节点渲染的规格来源）

### 5.3 执行顺序

1. 先摘 `ui_shell` 分支，Android 强制 Web
2. 按包删除 Compose 文件，每删一个包跑一次构建
3. 清理 `build.gradle.kts`
4. 删除能力与设置入口
5. 全量构建 + 真机回归

## 六、安全与权限

| 项 | 设计 |
|---|---|
| 扫码权限 | manifest 声明 + 运行时申请；拒绝即失败 |
| 网络白名单 | `httpAllowlist` 指向 QCBookLog 后端域名/IP |
| 登录态 | 插件独立 CookieJar，不共享宿主凭据 |
| 删除操作 | 必须二次确认（`button` + `question` 节点） |
| 外部站点 | 不引入；插件只读接口 |

## 七、明确不做

- 站点承载 / 外部网址模式
- 书架、批量导入导出、OCR、装帧视觉
- 年度报告动画与 LLM 生成
- 跨页拖拽、Compose 端分页
- 沉浸式 Surface（等 Folia 任务）
