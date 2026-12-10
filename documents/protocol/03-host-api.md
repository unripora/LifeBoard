# 03 · 宿主 API（`ctx.*`）

> **单一事实源**：`shared/src/jvmMain/.../plugin/js/JsHostFunctions.kt`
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

宿主当前**已实现并验证**的能力名：

| 名称 | 含义 |
|---|---|
| `contract.errorCode` | 结构化错误码与错误信封 |
| `contract.loginIntent` | 登录意图（open/submit/restart/abandon） |
| `ctx.files.write` | 插件私有目录写入 |
| `ctx.credentials` | 凭据读写 |
| `ctx.dataset` | 跨插件共享数据集（provider 发布、consumer 授权后按游标读取） |

**不在列表里的能力不要声明**。例如 `runtime.lifecycle` 目前只做到"解析声明"，
回收默认关闭，因此未列入——声明它会被拒载。

新增能力时：先在代码里实现并通过测试，再加入 `HostCapabilities.ALL`，
最后同步本表与 `ctx.d.ts`。**先加表后实现属于违约**。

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
