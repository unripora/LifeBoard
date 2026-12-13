# 03 · 宿主 API（`ctx.*`）

> **能力名单一源**：`rust/lifeboard-core/src/plugins/capabilities.rs`
> （Kotlin `HostCapabilities` 与之逐项对齐，由 core 测试锁死漂移）
> **函数清单单一源**：`shared/src/jvmMain/.../plugin/js/JsHostFunctions.kt`
> 类型声明：`js-plugins/types/ctx.d.ts`（与宿主函数集由测试双向锁定）
> 用法与示例见 [插件编写指南](../插件编写指南.md)

## 分组

| 组 | 数量 | 说明 |
|---|---|---|
| `ctx.credentials.*` | 5 | 凭据读写（加密存储） |
| `ctx.files.*` | 5 | 插件私有目录读写（明文） |
| `ctx.recentMetrics` / `ctx.report*` | 4 | 历史指标读取与上报 |
| `ctx.backfill` | 1 | 交给宿主逐日回补（任务环进度、可取消） |
| `ctx.task.*` | 2 | 宿主驱动通用后台任务（声明任务 + 读取状态，插件导出 `taskStep`） |
| `ctx.surface.read` | 1 | 声明式读取沉浸页 DOM（仅 Android 独立容器；桌面暂未接入） |
| `ctx.surface.json` | 1 | 在沉浸页里同源 GET 取 JSON（双端已接入，绕机器客户端拦截） |
| `ctx.auth.ensureSession` | 1 | 借用本插件沉浸页的登录 Cookie（Android 与桌面均已接入） |
| `ctx.log.*` | 4 | 日志 |
| `ctx.pluginId` | 1 | 当前插件 id |
| `ctx.http.*` | 17 | HTTP、cookie、会话、自签 CA |
| `ctx.crypto.*` / `ctx.codec.*` | 12 | 摘要、随机数、base64、UTF-8 |
| `ctx.ws.*` | 6 | WebSocket 长连接 |
| `ctx.live.*` | 6 | 宿主托管的实时订阅（断线重连/心跳/暂停） |
| `ctx.stream.emit` | 1 | 增量输出 |
| `ctx.session.emit` | 1 | 会话主动推送 |
| `ctx.dataset.*` | 3 | 跨插件共享数据集（发布 / 按游标读取 / 元信息） |

具体函数名请查 `JsHostFunctions.kt`——**不要按本文档数量硬编码**，
新增能力会随时出现且不递增 `apiVersion`。

## 能力集合（`requires` 可匹配项）

宿主当前**已实现并验证**的能力名。名称与判定逻辑只在 core `plugins/capabilities.rs` 定义一份，
Android 与桌面加载器都按它校验：未满足即在加载期拒载，不会放行到运行期才报 `undefined`。

| 名称 | 含义 | 端 |
|---|---|---|
| `contract.errorCode` | 结构化错误码与错误信封 | 双端 |
| `contract.loginIntent` | 登录意图（open/submit/restart/abandon） | 双端 |
| `contract.surfacePage.v1` | 页面查询区分 view/surface，允许运行时 `webPage({budgetMs})` | 双端 |
| `contract.surfaceSkin.v1` | 沉浸页皮肤（`surface/skin.js`/`.css`，document-start 注入） | 双端 |
| `ctx.files.write` | 插件私有目录写入 | 双端 |
| `ctx.credentials` | 凭据读写 | 双端 |
| `ctx.notify` | 插件主动发本地通知 | 双端 |
| `ctx.live` | 宿主托管的实时订阅（断线重连/心跳/暂停） | 双端 |
| `ctx.metricSeries` | 历史指标时间桶聚合查询 | 双端 |
| `ctx.dataset` | 跨插件共享数据集（provider 发布、consumer 授权后按游标读取） | 双端 |
| `ctx.surface.read` | 读取本插件打开的沉浸页 DOM（声明式规格） | 仅 Android |
| `ctx.auth.ensureSession` | 把沉浸页登录 Cookie 同步到插件自己的 HTTP 会话 | 双端 |
| `ctx.surface.json` | 在沉浸页里同源 GET 取 JSON（绕过 Cloudflare 对机器客户端的拦截） | 双端 |

**不在列表里的能力不要声明**。例如 `runtime.lifecycle` 目前只做到"解析声明"，
回收默认关闭，因此未列入——声明它会被拒载。`ctx.task` 已实现但未通过真机取消/进度验收，
同样不列入。

桌面与 Android 的差异目前只有 `ctx.surface.read`（桌面容器尚未接入读取通道）；
`ctx.auth.ensureSession` 与 `ctx.surface.json` 桌面已通过 WebView2 沉浸通道接入，不可再按旧文档判为"桌面不支持"。

新增能力时：先在代码里实现并通过测试，再加入 core `plugins/capabilities.rs` 的
`ALL_CAPABILITY_NAMES`（桌面再按实际接线情况决定是否加入 `DESKTOP_SUPPORTED`），
同步 Kotlin `HostCapabilities.ALL`，最后更新本表与 `ctx.d.ts`。**先加表后实现属于违约**。

## 调用约定

| 约定 | 说明 |
|---|---|
| 参数 | 位置参数；复杂结构传对象或 JSON 字符串 |
| 返回值 | 同步能力直接返回；异步能力返回 Promise |
| 错误 | `ctx.*` 失败抛异常；可用 `ctx.makeError(code, message)` 构造结构化错误 |
| 上下文 | `ctx` 只在方法调用期间有效；**不要**在模块顶层读取后缓存整个对象 |
| 并发 | JS 执行仍串行（单线程），但 **HTTP 请求在宿主侧并行**：`Promise.all` 是真正并发（桌面端已实现）。跨插件互不影响 |

## 线程与异步

- 插件跑在**专用单线程**上；`await` 宿主能力时该线程会让出，不会阻塞界面
- HTTP 请求由宿主放在插件线程之外执行，完成后经结果队列回投；插件内可安全使用 `Promise.all`（建议限并发 ≤ 4）
- `ctx.ws.recv` 是**拉取模型**：后台循环靠宿主泵推进，不是事件回调
- 一次调用长期不返回会堵住同插件的其它调用（采集、健康检查排在后面）。回补历史请用 `ctx.backfill` 交给宿主，它会逐日调用并释放线程；通用游标型长任务用 `ctx.task.run` + 导出 `taskStep`，宿主会按批调用并在批间让出

## 宿主驱动任务（`ctx.task`）

- 插件在动作里调 `ctx.task.run({ kind, title, total?, unit?, cursor?, budgetMs? })`，
  立即返回 `{ id }`；宿主在自己的线程/协程里按批调用插件导出的
  `taskStep({ taskId, kind, cursor, done, total, budgetMs })`。
- `taskStep` 返回 `{ cursor?, done?, message?, finished?, failed? }`；**游标先落盘再返回**，
  崩溃后以插件落盘值为准，宿主记录的游标只做本次透传。
- 同一 `(pluginId, instanceId)` 同时只允许 1 个运行中任务；运行期间持有租约，
  卸载/停用/覆盖安装/清数据会被拒绝。
- 取消只置标志，宿主不再调用下一批；任务状态显示「已取消（N）」。
- 单批预算由插件自律（默认 5000ms）；当前端无法中断卡在 HTTP 的批次，
  契约按「预算 + 超时告警」执行，不承诺强制结束。
- 桌面 Rust 与 Android（Kotlin 驱动 + Rust 任务表）已实现；Rust 核心不可用时
  没有任务表，调用会抛错，插件需 `try/catch` 回退。
  `ctx.task` **暂未列入** `HostCapabilities.ALL`，不要写进 `requires`。

## 沉浸页读取（`ctx.surface.read`）

- 前提：manifest `requires` 声明 `ctx.surface.read`；页面由**本插件**在当前端以独立容器打开；
  容器处于前台且未被折叠。
- 只接受**声明式规格**，宿主生成脚本执行：

  ```js
  const rows = await ctx.surface.read({
    selector: 'article',            // 根节点，必填
    limit: 20,                      // ≤ 100
    waitFor: 'article',             // 可选，先等节点出现（200ms 轮询，最多 3s）
    fields: {
      title: { selector: 'h2' },              // 字段自身选择器，可省略
      link: { selector: 'a', attr: 'href' },  // attr 仅限白名单
    },
  })
  ```

- 只读：不会点击、输入、滚动或触发导航；不允许提交任意 JS。
- 属性白名单：`href` `src` `title` `alt` `datetime` `data-*`；`value` 等敏感属性一律返回 `null`。
- 限制：每分钟 30 次；单次结果 ≤ 64 KB（超限 `READ_TOO_LARGE`）；字段文本单条 ≤ 4096 字符。
- 失败语义：容器未打开/已折叠 → `READ_UNAVAILABLE`；未声明能力 → 直接抛错；
  桌面端尚未接入读取通道，调用如实报错，**不会**伪造成功。
- 典型用法是后台回调（会话事件、宿主任务、定时流程）在用户停留沉浸页时补充结构化信息；
  站点 API 仍是首选，读取只作补充，插件必须自带回退。

## 借用沉浸页登录态（`ctx.auth.ensureSession`）

- 前提：manifest `requires` 声明 `ctx.auth.ensureSession`；当前端注入 `WebCookieProvider`。
  Android 与桌面均已接入——桌面通过 WebView2 `GetCookies` 把沉浸页 Cookie 注入插件的
  HTTP 会话（Rust 侧全局 CookieJar），不再是"桌面声明即拒载"。
- 调用：`await ctx.auth.ensureSession({ origin? })` → `{ loggedIn, cookieNames, reason? }`。
  `origin` 省略取 `manifest.httpAllowlist` 第一项。
- 为什么需要：沉浸页登录态在 WebView `CookieManager`，`ctx.http` 用宿主按插件/实例派生的独立
  `CookieJar`，两套存储不互通；本能力只做「搬运」，不是让用户重新登录。
- 边界：只接受 `httpAllowlist` 内的主机；只搬 Cookie（不动 localStorage/IndexedDB/页面变量）；
  搬的是「插件自己打开的沉浸页」那一刻的登录态，不是宿主账号。
- 成功后同时刷新该 origin 的 `originSessions`（沿用已缓存 UA），后续 `ctx.http` 请求直接带登录态。
- 未登录返回 `loggedIn: false`（不抛错），插件据此引导用户进沉浸页登录。

## 沉浸页同源取 JSON（`ctx.surface.json`）

- 前提：manifest `requires` 声明 `ctx.surface.json`；页面由本插件以沉浸容器打开且处于前台。
- 调用：`await ctx.surface.json({ url })` → 站点返回的 JSON（宿主已解析成对象/数组）；失败 reject。
- 只接受 `httpAllowlist` 内的 origin、只允许 GET，有超时、响应大小与限流上限。
- 为什么需要：Cloudflare 等防护会把宿主进程直连判成机器客户端（403），而浏览器顶层同源请求
  带着真实指纹与该站点自己的 `cf_clearance`，能正常返回。
- Android 与桌面（WebView2 沉浸通道）均已接入；没有表面通道的端在加载期拒载。
- 与 `ctx.surface.read` 的分工：read 把 DOM 解析成结构化字段，json 直接拿页面登录态请求站点接口；
  两者都依赖沉浸页通道，但 json 不依赖 DOM 结构，站点改版时更稳。

## 数据集总线（`ctx.dataset`）

- provider 在 manifest `datasets` 里声明 `key` / `schema`，用 `ctx.dataset.publish` 写入；
  consumer 在 `consumes` 里声明 `{ provider, key, schema }`，用 `ctx.dataset.query` 按 `afterSeq` 增量读取。
- **内容寻址 upsert**：同一 `record.id` 的 `data` 文本未变时不写库、不分配新 `seq`，
  因此 provider 可以每轮重复发布同一批数据。
- 消费必须由用户在插件详情「设置 → 数据共享」授权；未授权返回 `DATASET_NOT_GRANTED`，
  schema 不匹配返回 `DATASET_SCHEMA_MISMATCH`，**不会**静默返回空数组。
- `seq` 只增不减；`hasGap` 为真表示游标之前的数据已被配额淘汰，不能当作「没有新数据」重置游标。
- 声明了 `retentionDays` 时，每次发布顺带清理过期记录；保存量受条数/字节配额约束。
- 宿主详情页可查看每个账号实例的记录数与占用，并可手动清空单个数据集。
- 首版本地生效，不参与多设备同步。
