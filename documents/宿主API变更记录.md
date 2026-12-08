# 宿主 API 变更记录

给插件作者看的。「宿主」指 LifeBoard App 本身，本文档记录它向插件开放的能力
在什么时候、以什么方式变了。

配套阅读：[插件编写指南](./插件编写指南.md)（怎么用）、[manifest.json 与版本](#两套版本号不要混)（本文第二节）。

---

## 两套版本号，不要混

插件的 manifest 里有 `apiVersion`，那是**JS 接口版本**，管的是 `ctx.*` 这一套函数。
它和 App 的版本号（`versionName`）、以及 APK 插件的契约版本是三个独立的编号。

| 版本号 | 在哪 | 管什么 | 谁递增 |
|---|---|---|---|
| `manifest.apiVersion` | 插件的 `manifest.json` | `ctx.*` 函数集 | 宿主，见下表 |
| App `versionName` | LifeBoard 的安装包 | 整个应用 | 宿主发布时 |
| `PluginApi.VERSION` | APK 插件的编译期常量 | `SourcePlugin` 的 Kotlin 方法签名 | 宿主，仅破坏性变更 |

**插件声明 `apiVersion` 高于本机 App 支持的版本时会被拒绝加载**，并提示用户升级 App。
低于或等于则正常加载——新能力是纯增量，老插件不需要跟着改。

> 不确定该填哪个版本：填你**实际用到的最新能力的版本**。只用 v1 的函数就填 `1`，
> 用到表单编码就填 `2`。填高了会让老版本 App 拒绝加载，填低了不会出问题。

---

## JS 接口版本（`manifest.apiVersion`）

### v5 — 对话节点化 + 清单选择 + 多会话

**这一版是本文件里唯一一次真正的破坏性变更**：删了字段、改了 `session` 的 key 语义。
宿主**不会**因此拒绝加载旧插件——真正的保护是「旧结构渲染成占位」+ 内置插件已重新打包。
请务必按本表核对，并按指南改写。

| 变化 | 性质 | 说明 |
|---|---|---|
| `chat` 节点 | 新增 | 对话流。宿主负责角色区分、左右对齐、连续消息合并、轮次间隔、流式光标、自动贴底。替代「`list` + 绑定」的旧写法 |
| `ChatMessage.id` / `ChatMessage.turnId` | 新增 | 稳定标识（去重）与轮次分组（让用户看出「这一组是一问一答」） |
| `picker` 节点 + `PickerCandidate` / `PickerMode` | 新增 | 从一份会变的清单里弹层选择。解决「弹出选择时选不了」 |
| `code.language` | **删除** | 宿主不做语法高亮。存一个不用的字段比不提供更误导；要标注语言请写在 `text.title` |
| `text.card` | 新增 | 是否套卡片，默认 `true`。修「`text` 无条件套卡片」与「`column.card` 是唯一决定卡片字段」这个自相矛盾 |
| `list.itemActionId` / `list.itemPayloads` | 新增 | 整行可点 |
| `select.selectedValues` | 新增 | 受控选区。树重建不再丢选中；留空退回旧语义 |
| `select.options[].payload` | 新增 | 选项可携带结构化数据 |
| `image.aspectRatio` | 修正 | 以前解析了但不用，现在真正按比例占位，图片出来不再把页面顶下去 |
| `table.columns[].align` | 修正 | 以前解析了但不用，现在生效 |
| `list.maxHeightDp` 为 0 时 | 修正 | 不再硬顶 2000dp（超出的内容以前根本看不到） |
| `session:<key>:*` 的 `<key>` | **语义变更** | 以前宿主忽略它、只认第一条会话；现在按 key 隔离消息表。切换会话 = 换 key |
| `session` 源新增 `turnState` | 新增 | `idle`/`waiting`/`ended`/`disconnected`，机器可读。别再解析 `status` 文案判状态 |
| 绑定源 `sessionList` | 新增 | `sessionList::items`（中间段留空，清单源没有实例 key） |
| `SessionConfig.options.sessionKey` | 新增约定 | 宿主每次 `sessionStart` 都会带这个保留键，值是当前会话的 key。插件据此「只换订阅、不重复认证」 |
| `chat` / `picker` 的排序标签 | 新增 | `plugin.blockOrder.<id>` 里新增 `chat` / `picker` 两种类型的 key，旧偏好不受影响 |

**旧插件会怎样**：返回旧结构（如 `code` 带 `language`）不会整页崩溃——多余字段被忽略；
但依赖「只有第一条会话」的多会话插件会看不到后面的会话。`dsh` / `mihealth` 已同批
重新打包并递增 `versionCode`，**旧插件包需重新安装**。

### v5 同代增补 — 插件主动通知

纯增量，**不递增 `apiVersion`**。

| 变化 | 说明 |
|---|---|
| `ctx.notify({ title, body?, tag? })` | 插件主动发一条本地通知。返回 `{delivered:'weak'\|'strong'\|'none'}`；被限频时额外带 `reason:'rate-limited'` |
| 限频 | 每插件每小时最多 10 条，超出不投递也不抛异常 |
| 同 tag 覆盖 | 相同 `tag` 复用同一条通知 id，新的一条覆盖旧的 |
| 权限 | 安卓 13+ 需 `POST_NOTIFICATIONS`；未授权返回 `none`。安卓端的通知通道由实现方按需建立 |
| 点击 | `payload = plugin:<插件 id>`。安卓端直达该插件详情页；桌面端只把主窗口唤回前台（桌面通知无深链诉求） |

**旧宿主会怎样**：`ctx.notify` 不存在，调用会以 `is not a function` 失败。
用到它的插件请在 manifest 里把 `apiVersion` 提到 5，并提示用户升级 App。

### v5 同代增补 — 顶栏 / 常驻通知卡片

纯增量，**不递增 `apiVersion`**：旧宿主不会调用 `headerUi`，插件行为不变。

| 变化 | 说明 |
|---|---|
| 新导出 `headerUi()` | 可选返回 `HeaderCard[]`。桌面显示在自绘顶栏，Android 显示在常驻通知 |
| 卡片字段 | `id`、`title`、`icon`、`value`、可选 `caption` / `tone` / `actionId` / `actionValue` |
| 数量与长度 | 单插件最多 4 张；`title ≤ 40`、`value ≤ 16`、`caption ≤ 24`；超出或非法项被丢弃 |
| 图标 | 只能是宿主内置图标名（book / weather / steps / star / dot 等），未知回退 `dot` |
| 点击 | 有 `actionId` 时回传 `onAction`；没有则打开插件详情 |
| 沉浸页入口 | `launch: 'surface'`：点击进入沉浸页，不回调 `onAction`；地址改由可选导出 `webPage({ budgetMs })` 按账号实例返回（`{ external }` 或 `null`）。入口不再携带 `launchUrl`；宿主有 2500ms 解析截止，非法地址回退 manifest/包内页面 |
| 性能 | 宿主会定时刷新；不要在 `headerUi` 里做重网络请求，失败返回空数组 |

**旧宿主会怎样**：不会调用 `headerUi`，插件顶栏卡片不显示，但采集、详情页等既有能力不受影响。

### v5 同代增补 — 包内皮肤（`surface.skin`）

纯增量，**不递增 `apiVersion`**：没声明 `surface.skin` 的插件行为完全不变。

| 变化 | 说明 |
|---|---|
| manifest `surface.skin` | `{ script?, style? }`，至少一项；路径必须在包内 `surface/` 下，扩展名分别为 `.js` / `.css`，单文件 ≤ 256 KiB；非法声明整包拒载 |
| 解析快照 | `plugin.web.page` 的 `surface` 结果新增 `resolutionId`、`origin` 与 `skin.declarationDigest`；`view` 不登记快照、不返回这些字段 |
| 桥方法 `surface.skin.set` / `surface.skin.clear` | 只有壳层调用，插件页面拿不到。返回 `{ state: 'active' \| 'inactive' \| 'cleanup-pending', safeToNavigate, reason? }`；`cleanup-pending` 时前端不得挂目标页面 |
| 授权桥方法 | `surface.skin.auth.status` / `grant` / `list` / `revoke`，记录绑定 pluginId、包摘要、声明摘要与**具体 origin** |
| 运行范围 | 只对本次解析出的具体 origin 的文档（含同源子 frame）生效；跨域重定向与宿主自身页面不注入 |
| 平台差异 | 桌面 WebView2 有 200ms 激活等待，超时返回 `cleanup-pending` 并由后续 clear 收口；Android 用 `WebViewCompat` 的 document-start 同步注册，无该预算，不支持时返回 `inactive` |
| 清理时机 | 主文档刷新 / 关闭、撤销授权、停用、卸载、清数据、覆盖安装前，均使会话失效并移除注册；晚到的注册完成后立即移除 |
| 已知限制 | Android 宿主页已改为回环 `http://127.0.0.1:18412`（仍是安全上下文），并允许明文网络，沉浸页可直接加载局域网 http；https 站点仍由站点自身证书校验 |

**旧宿主会怎样**：不读 `surface.skin`，皮肤不生效，页面仍按普通沉浸页打开。若 manifest 的
`requires` 声明了 `contract.surfaceSkin.v1`，旧宿主会因能力不满足而拒载该插件，发布说明里
应提示用户升级。

### v5 同代增补 — 滑块与条件/网格布局

纯增量，**不递增 `apiVersion`**：老插件不写这些节点就完全不受影响。

| 变化 | 说明 |
|---|---|
| 新节点 `slider` | 数值调节。字段：`actionId`（必填）、`label`、`min`、`max`、`step`、`value`、`unit`、`enabled`。**松手才提交**：拖动中只改本地状态，`onValueChangeFinished` 时以 `onAction(actionId, 数值文本)` 回传一次，数值不带无意义小数位（`50` 而不是 `50.0`） |
| 新节点 `when` | 条件容器：`condition`（布尔绑定或静态布尔）、`children`、`fallback`。条件变化只重组这一支，不整页刷新；绑定不可用时按假处理 |
| 新节点 `grid` | 固定列网格：`columns`（收敛到 1–4）、`children`、`spacing`。非 lazy 实现，避免卡片内嵌滚动与外层页面抢手势；两端列数一致，不做设备断点 |
| `when.condition` 绑定 | 新增绑定点。数据源可用性与 `session:<key>:inputEnabled` 等布尔字段一致 |
| 排序标签 | 新增 `slider` / `when` / `grid` 三种类型 key，旧偏好不受影响 |

**旧宿主会怎样**：不认识的 `slider` / `when` / `grid` 会渲染成「此版本暂不支持」
占位，不会静默消失。`when` 里被包住的内容在旧宿主上看不到，因此用到布局节点的插件
建议在发布说明里提示用户升级 App。

### v5 同代增补 — 宿主回补任务（`ctx.backfill`）

纯增量，**不递增 `apiVersion`**。

| 变化 | 说明 |
|---|---|
| `ctx.backfill(days)` | 请求宿主按天回补历史数据：宿主会**逐日调用本插件的 `fetch(date)`**，每天之间释放插件线程，详情页等请求可以插进来 |
| 返回值 | 宿主任务 id（数字），仅用于日志 |
| 进度与取消 | 进度进右下角任务环（「第 N/M 天」），任务弹窗里可取消；取消在下一个「天」边界生效，单日内部无法中断 |
| 失败语义 | 宿主不支持（旧版本 / Kotlin 回滚路径）时**抛错**。插件必须 catch 并回退到自身逻辑，不要当成成功 |
| 数据口径 | 宿主只调 `fetch`，落库走与常规同步相同的链路；不额外改历史聚合值 |

**旧宿主会怎样**：`ctx.backfill` 不存在，调用以 `is not a function` 失败；插件按上面的
「失败语义」回退即可，老宿主上的行为与升级前一致。

### v5 同代增补 — 实时订阅与趋势图

纯增量，**不递增 `apiVersion`**。

| 变化 | 说明 |
|---|---|
| `ctx.live.watch/next/pause/resume/close/state` | 宿主托管的实时订阅。`watch(url,{headers?})` 同步返回 id；`next(id)` 取 `open/message/reconnecting/closed` 事件；`pause/resume` 暂停期间只保留最新一条；`close` 主动关闭 |
| 重连与心跳 | 非主动关闭时按 1s→2s→4s…（上限 30s）无限重连；WebSocket 30s ping 帧。每插件最多 8 条订阅 |
| `ctx.metricSeries({metricKey,days?,bucket?,agg?})` | 宿主侧时间桶聚合，返回 `[{label,value}]`。`bucket` 为 `day/week/month`，`agg` 为 `avg/min/max/sum/count`；本地时区、周起点周一、空桶补零 |
| 折线图多序列 | `chart.kind='line'` 新增可选 `series: [{name, points}]`；旧插件只传 `points` 不受影响 |

**能力声明**：可在 manifest 的 `requires` 里写 `ctx.notify` / `ctx.live` / `ctx.metricSeries`，
宿主用 `HostCapabilities` 精确匹配；旧宿主不认识这些名字会拒载并提示升级宿主，比运行时
`is not a function` 更早暴露问题。`hour` 桶不受支持（指标按天聚合），传了会明确报错。

### v5 同代增补 — 悬浮窗节点与处理过程展示方式

纯增量，**不递增 `apiVersion`**：只是多了一个节点类型和一个可选字段，
老插件不写就完全不受影响。

| 变化 | 说明 |
|---|---|
| 新节点 `sheet` | 页面上只渲染一行入口，点击后把 `children` 放进悬浮层。字段：`title`、`triggerLabel`、`triggerDetail`、`children` |
| `chat.detailPresentation` | `inline`（默认，就地展开）或 `sheet`（气泡只留入口，点击弹悬浮窗） |

悬浮层尺寸由宿主决定，插件不参与：宽度与详情页卡片一致（手机为屏宽减两侧边距，
桌面随窗口变宽），高度上限为可用高度的 80%，超出时窗内滚动。

适用场景：处理过程（思考 / 工具调用记录）、待用户确认的问题卡。把 `question`
包进 `sheet` 后，页面上只留「有 N 个问题待确认」，不再占掉大半页面。

**旧宿主会怎样**：不认识的 `sheet` 节点会渲染成「此版本暂不支持」占位；
`chat.detailPresentation` 被忽略，按 `inline` 处理。建议使用这两项能力的插件
在 manifest 中把 `apiVersion` 提到 5，并提示用户升级 App。

### v4 — 详情页改为可组合节点树 + `ctx.report`

**破坏性**：`detailUi` 不再返回 9 种固定区块（`text`/`statusCard`/`buttonRow`/`chart`/
`customImage`/`messageList`/`inputBox`/`approval`/`conversation`），改为返回节点树。
旧 `type` 会被渲染成「此版本暂不支持」的占位，**不再有对话区**。请按
[插件编写指南](./插件编写指南.md) 的「详情页 UI：可组合节点树」改写。

| 变化 | 说明 |
|---|---|
| `detailUi` 返回 `UiNode` 或 `UiNode[]` | 容器（`column`/`row`/`collapsible`/`spacer`/`divider`）+ 内容 + 交互 + 媒体节点，可任意嵌套 |
| `{binding:'<source>:<key>:<field>'}` | 新增绑定点：只允许用在 `list.items` / `text.body` / `statusCard.value` / `input.enabled`。本期数据源仅 `session`（`messages`/`status`/`inputEnabled`） |
| `input.submitTo` | 输入直接投给数据源（会话就是这么收输入的），不进 `onAction` |
| `onAction` 的 `refreshUi` | 字段由 `blocks` 改为 `root`（单棵节点树） |
| `ctx.report(key, value, at?)` | **新增**：事件型指标的即时累加上报。同一天多次调用累加；key 须在 `manifest.metrics` 声明 |
| `ctx.stream.emit` | **函数保留、详情页不再显示**。原有落点（往最后一个消息列表追加）随固定区块一起删除；流式文本请用 `ctx.session.emit` 的 `delta` |

### v2 — 表单、超时重试、错误分类、二进制文件

纯新增，**不破坏 v1**。声明 `1` 的插件照常工作。

| 新增 | 说明 |
|---|---|
| `ctx.http.form(params)` | 表单编码，支持对象与 `[[key, value]]` 二元组数组 |
| `ctx.http.postForm(url, params, options, session)` | 表单 POST，自动带 `application/x-www-form-urlencoded` |
| `ctx.http.lastError()` | 上一次失败的稳定分类：`timeout` / `connect` / `dns` / `tls` / `other` |
| `options.timeoutMs` | 单次请求超时（1s～180s） |
| `options.retry` | 是否允许网络层重试；默认只对 GET/HEAD/OPTIONS 开启 |
| `ctx.files.readBase64(path)` | 读二进制文件 |
| `ctx.files.writeBase64(path, b64)` | 写二进制文件 |

**为什么加这些**：这四项是写插件时几乎必然撞上的空白，而每一项都有「抄错了也不报错、
只是在服务端表现为参数错误」的特征。收进宿主是为了让每个插件不用各抄一份。

### v1 — 初始版本

凭据、日志、基础 HTTP（含会话与 cookie）、crypto、codec、历史数据、发消息。

---

## 行为变更（不影响版本号，但会影响你的插件）

这类变更不新增函数、不改签名，但**同一个调用现在表现不同**，需要留意。

### `fetch` 的返回值：增加了失败语义

`fetch` 现在可以返回带 `status` 的对象，用来区分「没数据」和「没取到」：

```js
{ status: 'empty', reason: '当天没有运动记录' }
{ status: 'temporary', message: '请求超时', retryAfterSeconds: 60 }
{ status: 'authRequired', message: '登录已过期' }
{ status: 'failure', message: '接口结构变了' }
```

**裸数组仍然合法**，等同于 `{ status: 'success', metrics: [...] }`，现有插件不用改。

但两件事变了：

1. **`status` 写错现在是失败，不再当成成功**。写 `sucsess` 会得到一条明确的
   「无法识别的 status」错误，而不是静默变成「今天没数据」。
2. **`fetch` 抛异常不再等同于空列表**。抛错会被记为一次失败并在面板上显示原因，
   用户能看出「这次没取到」。

建议（不是必须）把「不确定有没有」的情况从返回空数组改成 `temporary`，
这是本次变更最想解决的问题——见[插件编写指南 · fetch](./插件编写指南.md#export-async-function-fetchdate-ctx)。

### 插件多账号实例

宿主新增「插件实例」维度：同一插件包可添加多个账号，各自独立登录、采集与展示。

- **插件零改动**：`ctx.pluginId()` 仍返回 manifest 的插件 id；每次调用所属的实例
  由宿主自行注入并隔离。
- **隔离范围**：凭据、Cookie 与会话、插件数据目录、运行时槽位、健康状态、
  主动通知的 tag 都按实例分开。
- **默认账号兼容**：升级前的老数据全部归入默认账号，删除实例只隐藏当次账号，
  历史指标保留。

详见[插件编写指南 · 多账号实例](./插件编写指南.md#49-多账号实例)。

---

## APK 插件契约（`PluginApi.VERSION`）

与 JS 插件无关，只有写 Kotlin 插件的人需要关心。

### v5 — 详情页改为可组合节点树

`SourcePlugin.detailUi` 由 `List<UiBlock>` 改为返回 `PluginNode?`，`ActionResult.RefreshUi`
的字段由 `blocks` 改为 `root`。旧 `UiBlock` 系列类型**整体删除**，不保留兼容层。

对**编译型**插件是二进制破坏（旧插件编译出 `()Ljava/util/List;`，新宿主调
`()Lcom/lifeboard/plugin/api/PluginNode;`），必须重新编译。

> ⚠️ `PluginApi.MIN_VERSION` 已抬到 5，但**当前仓内没有任何代码读取它**——
> 也就是说它只是契约声明，不会真的拦下旧插件。别指望它挡人，靠发布新版插件包。

### v4 — `fetch` 返回 `FetchResult`

`SourcePlugin.fetch` 从 `List<PluginMetric>` 改为返回 `FetchResult`。

**这是破坏性变更**：已编译的旧插件在二进制层面就对不上，调用会抛 `NoSuchMethodError`。

### v3 — 详情页声明式 UI

新增 `detailUi` / `onAction` 与 `UiBlock`（v5 已删除，由 `PluginNode` 取代）、`ActionResult`。
两个方法都有默认实现，**非破坏性**：声明 2 的插件照常加载，只是详情页没有自己的区块。

### v2 — 多轮登录

`login` 增加 `inputs` 参数，`LoginResult` 增加 `NeedInput`（验证码、二次验证必须有地方表达）。
破坏性：旧插件实现的是单参数 `login`。

### v1 — 初始契约

---

## 给宿主维护者的两条规则

1. **新增能力不升版本号，也不升 `PluginApi.VERSION`**。只有删函数、改参数形态、
   改返回结构这类「老插件会崩」的变更才升。
2. **只有二进制层面的破坏才抬 `PluginApi.MIN_VERSION`**。为了加一个带默认实现的方法
   就提高最低版本，会让用户手上所有插件同时失效——换不来任何安全性。
