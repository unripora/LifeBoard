/**
 * 桥接协议的数据类型（与 Kotlin 侧 `ApplicationServices` 的 DTO 逐项对齐）。
 *
 * 时间一律是字符串：JSON 数值承载 `Long` 会在 JS 侧丢精度，
 * 时区也会漂移，所以 Kotlin 侧统一格式化成字符串再给前端。
 */

export type ThemeMode = 'SYSTEM' | 'LIGHT' | 'DARK'

/** `barcode.scan` 的结果；用户取消时 code 为 null */
export interface BarcodeScanResultDto {
  code: string | null
}

export interface AppInfoDto {
  packageId: string
  versionName: string
  appLabel: string
  buildNumber: number
  osDescription: string
  deviceDescription: string
  minPlatform: string
  targetPlatform: string
  updatedAt: string
}

export interface PanelTabDto {
  tabId: string
  name: string
  order: number
  isBuiltin: boolean
  enabled: boolean
  route: string | null
}

export interface PanelCardDto {
  cardId: string
  type: string
  tabId: string
  order: number
  sourceKey: string | null
  metricKey: string | null
  /** 指标卡绑定的账号实例；空/缺省表示默认账号 */
  instanceId: string | null
  configJson: string | null
  enabled: boolean
}

export interface PanelListDto {
  tabs: PanelTabDto[]
  cardsByTab: Record<string, PanelCardDto[]>
}

export interface WeekScoreDto {
  date: string
  label: string
  value: number
}

export interface SourceHealthDto {
  displayName: string
  message: string
  state: string
  actionKey: string | null
}

export interface PanelTaskRowDto {
  taskId: number
  title: string
  enabled: boolean
  completed: boolean
  value: number
  threshold: number
  weight: number
  unit: string
  windowStartMinute: number
  windowEndMinute: number
  currentStreak: number
  bestStreak: number
  progress: number
  ruleSummary: string
  remindLevel: string
}

/** 指标卡读数：VALUE / NO_DATA / SOURCE_UNAVAILABLE */
export interface MetricReadingDto {
  state: string
  title: string
  valueText: string
  unit: string
  date: string | null
  fallback: boolean
}

export interface PanelOverviewDto {
  date: string
  available: boolean
  weightedScore: number
  totalWeight: number
  completedCount: number
  activeCount: number
  bestCurrentStreak: number
  weekScores: WeekScoreDto[]
  brokenSources: SourceHealthDto[]
  rows: PanelTaskRowDto[]
  metrics: Record<string, MetricReadingDto>
}

export interface MetricOptionDto {
  sourceKey: string
  metricKey: string | null
  label: string
  unit: string
  /** 默认账号为空串 */
  instanceId: string
  instanceLabel: string
}

export interface MetricSourceDto {
  sourceKey: string
  instanceId: string
  displayName: string
  groupName: string
  metrics: MetricOptionDto[]
}

/** `panel.card.add` 的结果；失败时 message 可直接展示 */
export interface CardAddResultDto {
  ok: boolean
  message: string | null
}

/** 任务编辑页数据契约（M5b-C）。枚举一律用 Kotlin 侧的名字 */
export interface WindowDto {
  startMinute: number
  endMinute: number
}

export interface ScheduleDto {
  windows: WindowDto[]
  startDate: string
  endDate: string
  /** DAILY / WEEKLY / MONTHLY / YEARLY / WORKDAY / CUSTOM_WEEKDAYS */
  repeatType: string
  /** 1=周一 … 7=周日 */
  weekdays: number[]
  anchorDay: number
  anchorMonth: number
}

export interface TaskDto {
  id: number
  title: string
  sourceKey: string
  /** MetricBucket 枚举名 */
  bucket: string
  threshold: number
  weight: number
  /** NONE / WEAK / STRONG */
  remindLevel: string
  doneRemindLevel: string
  doneToastEnabled: boolean
  windowOffsetMinutes: number
  ruleId: number
  /** FOLLOW_RULE / INDEPENDENT */
  timeSource: string
  enabled: boolean
  schedule: ScheduleDto
}

export interface BucketDto {
  name: string
  unit: string
  label: string
}

export interface TaskSourceDto {
  sourceKey: string
  displayName: string
  groupName: string
  buckets: BucketDto[]
}

export interface RuleDto {
  id: number
  sourceName: string
  bucketName: string
  summary: string
  keywords: string
}

export interface RuleGroupDto {
  packageName: string
  appLabel: string
  rules: RuleDto[]
}

export interface TaskSaveResultDto {
  ok: boolean
  taskId: number | null
  message: string | null
}

export interface TaskMarkResultDto {
  ok: boolean
  message: string | null
}

export interface TaskReevaluateResultDto {
  count: number
}

/** 图表卡读数（M5b-D）。state：OK / CONFIG_ERROR / NO_DATA / SOURCE_UNAVAILABLE */
export interface ChartPointDto {
  date: string
  value: number
}

export interface ChartSeriesDto {
  label: string
  unit: string
  /** LEFT / RIGHT */
  axis: string
  points: ChartPointDto[]
}

export interface ChartModelDto {
  /** 从第一个有数据的日期到最后一个，逐日铺满；缺口处没有点 */
  xLabels: string[]
  series: ChartSeriesDto[]
  leftUnit: string | null
  rightUnit: string | null
  warnings: string[]
  showLegend: boolean
}

export interface CategoryDto {
  label: string
  value: number
}

export interface ChartCardDataDto {
  cardId: string
  state: string
  /** ChartType 枚举名 */
  chartType: string
  title: string
  /** COMFORTABLE / COMPACT */
  density: string
  configError: boolean
  model: ChartModelDto | null
  categories: CategoryDto[] | null
  ringTarget: number | null
  message: string | null
}

/** 可画序列；taskId 只对需要任务的业务序列有值 */
export interface ChartSourceDto {
  sourceKey: string
  /** 选择器分组名（插件展示名 / 原生 / 自定义 / 内置） */
  displayName: string
  metricKey: string
  label: string
  unit: string
  taskId: number | null
}

/** 一张可添加的插件卡片（M5b-E）。size 取 SMALL / LARGE */
export interface PluginWidgetDto {
  pluginId: string
  pluginName: string
  widgetId: string
  title: string
  size: string
  instanceId: string
  instanceLabel: string
}

/** 插件顶栏/通知卡片（`plugin.header.list`） */
export interface PluginHeaderCardDto {
  pluginId: string
  pluginName: string
  cardId: string
  /** 默认实例为空串 */
  instanceId: string
  instanceLabel: string
  title: string
  icon: string
  value: string
  caption: string | null
  tone: string
  actionId: string | null
  actionValue: string | null
  /** 宿主级入口动作，目前仅 'surface'；与 actionId 同时存在时优先处理 launch */
  launch: string | null
  /** 站内位置：打开沉浸页时透传给 `webPage({ route })`，由插件拼成地址 */
  launchRoute?: string | null
  error: string | null
}

/** `surface.enter` 的最小落点结果；全屏 Surface 在后续里程碑接入 */
export interface SurfaceEnterResultDto {
  accepted: boolean
  pluginId: string
  state: string
}

/** 沉浸页本地 CA 状态（`surface.cert.status`，桌面端安装后返回同一结构） */
export interface SurfaceCertStatusDto {
  /** 当前平台是否支持安装本地 CA */
  supported: boolean
  /** 应用数据目录里是否已有可用 CA（首次安装/打开时生成） */
  generated: boolean
  /** 是否已出现在「当前用户 → 受信任的根证书颁发机构」 */
  installed: boolean
  /** SHA-1 指纹（大写无分隔），便于用户在证书管理器里核对 */
  thumbprint?: string
}

/** 沉浸页地址配置（`surface.config.get/set`） */
export interface SurfaceConfigDto {
  pluginId: string
  urls: string[]
  preferFastest: boolean
  /** 在沉浸页首页连续两次返回时的动作：最小化到应用（默认）或关闭沉浸页 */
  backBehavior: 'minimize' | 'close'
  /** 地址数量上限；`get` 会带，`set` 可不带 */
  maxUrls?: number
}

/** 一个候选地址的探活结果 */
export interface SurfaceProbeCandidateDto {
  url: string
  ok: boolean
  ms: number
}

/** `surface.probe`：全部候选的探活明细与最终选中地址 */
export interface SurfaceProbeDto {
  candidates: SurfaceProbeCandidateDto[]
  pickedUrl: string | null
  note: string | null
}

/** `surface.skin.set`：原生 document-start 注入的激活结果（M3） */
export interface SurfaceSkinSetDto {
  state: 'active' | 'inactive' | 'cleanup-pending'
  /** 是否可以先挂目标 iframe；cleanup-pending 必须为 false */
  safeToNavigate: boolean
  reason?: string
}

/** `surface.skin.clear`：失效并移除注册的结果（M3） */
export interface SurfaceSkinClearDto {
  cleared: boolean
  safeToNavigate: boolean
  reason?: string
}

/** 一条皮肤授权记录（M5）：绑定插件、包摘要、声明摘要与具体 origin */
export interface SkinAuthRecordDto {
  packageFingerprint: string
  skinDeclarationDigest: string
  origin: string
}

/** `surface.skin.auth.status`：当前快照是否已授权，以及该插件的全部记录 */
export interface SkinAuthStatusDto {
  pluginId: string
  granted: boolean
  origin: string | null
  records: SkinAuthRecordDto[]
}

/** `surface.skin.auth.grant`：为当前快照写入授权 */
export interface SkinAuthGrantDto {
  granted: boolean
  pluginId: string
  origin: string
}

/** `surface.skin.auth.list`：插件已授权的具体站点 */
export interface SkinAuthListDto {
  pluginId: string
  records: SkinAuthRecordDto[]
}

/** `surface.skin.auth.revoke`：撤销全部或指定来源的授权 */
export interface SkinAuthRevokeDto {
  pluginId: string
  revoked: number
  remaining: number
}

/** 一条消费授权：某个 consumer 被允许读取 provider 某个账号实例的数据集 */
export interface DatasetGrantDto {
  consumerPluginId: string
  consumerName: string | null
  providerInstanceId: string
  grantedAt: number
}

/** provider 侧某个账号实例的占用情况 */
export interface DatasetUsageDto {
  instanceId: string
  recordCount: number
  totalBytes: number
}

/** provider 视角：当前插件声明的数据集与已授权的消费方 */
export interface DatasetProviderRowDto {
  key: string
  schema: number
  displayName: string | null
  /** 已发布过数据的账号实例 */
  instances: string[]
  /** 与 instances 对应的记录数/占用字节 */
  usage: DatasetUsageDto[]
  grants: DatasetGrantDto[]
}

/** consumer 视角：当前插件声明要读取的数据集及授权状态 */
export interface DatasetConsumerRowDto {
  providerPluginId: string
  providerName: string | null
  datasetKey: string
  schemaVersion: number
  displayName: string | null
  /** 提供方当前声明里的 schema；null 表示未安装或未声明 */
  declarationSchema: number | null
  /** 提供方已发布过数据的账号实例 */
  instances: string[]
  usage: DatasetUsageDto[]
  grants: { providerInstanceId: string; grantedAt: number }[]
}

/** `plugin.dataset.auth.list`：数据共享授权总览 */
export interface DatasetAuthListDto {
  pluginId: string
  provider: DatasetProviderRowDto[]
  consumer: DatasetConsumerRowDto[]
}

/** `plugin.dataset.auth.grant`：写入一条授权后回显的绑定信息 */
export interface DatasetAuthGrantResultDto {
  consumerPluginId: string
  providerPluginId: string
  providerInstanceId: string
  datasetKey: string
  schemaVersion: number
  declarationDigest: string
}

/** `plugin.action` 的结果；message 只在插件希望提示用户时有值 */
export interface ActionResultDto {
  ok: boolean
  message: string | null
}

export interface PluginTableColumnDto {
  title: string
  weight: number
  /** START / CENTER / END */
  align: string
}

export interface PluginKeyValueDto {
  key: string
  value: string
  tone: string
}

/** 信息流条目（`feed` 节点）；缩略图只接受 https 与 data:image，见 `feedItemsOf` */
export interface PluginFeedItemDto {
  id?: string | null
  title?: string
  subtitle?: string
  /** Unix 毫秒 */
  timestamp?: number
  thumbnailUri?: string
  actionId?: string | null
  payload?: string | null
  /** 点击后直接打开沉浸页的站内位置；非空时宿主不回传 actionId */
  launchRoute?: string | null
}

export interface PluginSelectOptionDto {
  value: string
  label: string
  payload: string | null
}

export interface PluginChartPointDto {
  label: string
  value: number
}

export interface PluginChartSeriesDto {
  name: string
  points: PluginChartPointDto[]
}

/** 构成条的一段（睡眠分期这类「按类型拆时长」的数据） */
export interface PluginChartStageDto {
  label: string
  minutes: number
}

/** 插件内置图表（line / bar / ring / stage） */
export interface PluginChartSpecDto {
  kind: string
  unit?: string
  points?: PluginChartPointDto[]
  series?: PluginChartSeriesDto[]
  highlightIndex?: number
  bars?: PluginChartPointDto[]
  fraction?: number
  centerText?: string
  subtitle?: string | null
  stages?: PluginChartStageDto[]
  totalText?: string | null
}

/** chat 节点的一条消息（M6） */
export interface PluginChatMessageDto {
  /** USER / ASSISTANT / SYSTEM */
  role: string
  text: string
  id: string
  turnId: string
  timeLabel: string | null
  pending: boolean
  detail: string
}

/** picker 节点的一个候选（M6） */
export interface PluginPickerCandidateDto {
  id: string
  label: string
  detail: string
  tone: string
  disabled: boolean
}

/** question 节点的一个选项（M6） */
export interface PluginQuestionOptionDto {
  label: string
  description: string
}

/** question 节点的一道题（M6） */
export interface PluginQuestionItemDto {
  id: string
  question: string
  detail: string
  header: string
  multiSelect: boolean
  allowCustom: boolean
  options: PluginQuestionOptionDto[]
}

/**
 * 插件节点树（M5b-E）。
 *
 * 宿主手工序列化，字段按 `type` 取舍；所有字段都可选，前端按类型分支读取。
 * 交互节点的 `actionId` 为 null 时渲染成禁用态。
 */
export interface PluginNodeDto {
  type: string
  id?: string | null
  locked?: boolean
  /** 容器子节点 */
  children?: PluginNodeDto[]
  /** when 条件为假时的子树 */
  fallback?: PluginNodeDto[]

  spacing?: string
  card?: boolean
  title?: string
  wrap?: boolean
  size?: string
  summary?: string
  collapsed?: boolean
  triggerLabel?: string
  triggerDetail?: string
  condition?: boolean
  bound?: boolean
  /** grid 的列数；table 的列定义 */
  columns?: number | PluginTableColumnDto[]
  body?: string
  tone?: string
  emphasis?: string
  label?: string
  value?: string
  detail?: string
  spec?: PluginChartSpecDto
  dataUri?: string
  aspectRatio?: number
  contentDescription?: string
  fraction?: number
  valueText?: string
  code?: string
  items?: PluginNodeDto[][]
  itemsBound?: boolean
  /** feed 节点的条目；与 `list.items` 分开，避免二维节点归一化误伤对象条目 */
  feedItems?: PluginFeedItemDto[]
  dense?: boolean
  separator?: boolean
  maxHeightDp?: number
  emptyHint?: string
  itemActionId?: string | null
  itemPayloads?: string[]
  rows?: string[][]
  entries?: PluginKeyValueDto[]
  actionId?: string | null
  primary?: boolean
  enabled?: boolean
  payload?: string | null
  /** 宿主级入口动作，目前仅 'surface'；命中时宿主直接打开沉浸页，不回调 onAction */
  launch?: string | null
  /** 站内位置：打开沉浸页时透传给 `webPage({ route })`，由插件拼成地址 */
  launchRoute?: string | null
  placeholder?: string
  submitLabel?: string
  multiline?: boolean
  enabledBound?: boolean
  options?: PluginSelectOptionDto[]
  multiple?: boolean
  selectedValues?: string[]
  checked?: boolean
  min?: number
  max?: number
  step?: number
  unit?: string
  source?: string
  subtitle?: string
  durationSeconds?: number
  posterDataUri?: string
  autoplay?: boolean
  /** chat（M6） */
  selfName?: string
  peerName?: string
  showTime?: boolean
  /** INLINE / SHEET */
  detailPresentation?: string
  messages?: PluginChatMessageDto[]
  /** picker（M6） */
  /** MODAL / INLINE */
  mode?: string
  selectedIds?: string[]
  candidates?: PluginPickerCandidateDto[]
  /** question（M6） */
  callId?: string
  questions?: PluginQuestionItemDto[]
  /** input（M6）：非空表示输入投给会话源而非 onAction */
  submitTo?: string | null
}

export interface PluginSummaryDto {
  pluginId: string
  displayName: string
  packageName: string
  versionName: string
  archiveName: string
  metricCount: number
  trusted: boolean
  signatureHashes: string[]
  needsLogin: boolean
}

export interface PendingPluginDto {
  archiveName: string
  packageName: string
  versionName: string
  unsigned: boolean
  reason: string
  signatureHashes: string[]
}

export interface PluginListDto {
  installed: PluginSummaryDto[]
  pending: PendingPluginDto[]
  broken: PendingPluginDto[]
  ready: boolean
}

/** 列表页一行：已装插件 + 健康度与登录态（M5c-1） */
export interface PluginRowDto {
  pluginId: string
  displayName: string
  packageName: string
  versionName: string
  archiveName: string
  metricCount: number
  trusted: boolean
  /** null = 还没采集过，不是正常也不是异常 */
  healthy: boolean | null
  healthMessage: string
  signatureHashes: string[]
  needsLogin: boolean
  loginText: string
  needsLoginAction: boolean
  authStateUnknown: boolean
  /** manifest `logo` 的 data URI；未声明或读取失败为 null */
  logo?: string | null
  /** 是否声明了沉浸式页面能力；列表据此显示显示器图标 */
  surfaceAvailable?: boolean
}

export interface PluginPageDto {
  engineUnavailable: boolean
  installed: PluginRowDto[]
  pending: PendingPluginDto[]
  broken: PendingPluginDto[]
  /** 后台正在刷新健康度/登录态的插件 id；非空时前端短暂轮询 */
  refreshing?: string[]
}

/** kind：INSTALLED / CONFLICT / FAILED / CANCELLED */
export interface PluginInstallResultDto {
  kind: string
  packageName: string | null
  versionName: string | null
  existingVersionName: string | null
  message: string | null
}

export interface LoginFieldDto {
  name: string
  displayName: string
  secret: boolean
  hint: string
}

/** state：NEED_INPUT / SUCCESS / FAILED / CLOSED */
export interface LoginUiDto {
  pluginId: string
  instanceId: string
  displayName: string
  state: string
  prompt: string
  fields: LoginFieldDto[]
  captchaImage: string | null
  error: string | null
  canRestart: boolean
  message: string | null
  /** 登录成功时插件给出的账号名；用于回填实例名 */
  accountName: string | null
}

export interface PluginInstanceDto {
  instanceId: string
  label: string
}

/** plugin.detail：插件已不在盘上时 info 与 root 都为 null */
export interface PluginDetailDto {
  info: PluginRowDto | null
  root: PluginNodeDto | null
  instances: PluginInstanceDto[]
  instanceId: string
  /** 首次无缓存时为 true：先渲染宿主信息，后台拉取节点后再轮询回填 */
  rootLoading?: boolean
  /** 后台正在刷新 detailUi */
  refreshing?: boolean
}

export interface RawRecordDto {
  timestamp: number
  value: number
  detail: string
}

export interface PluginRawGroupDto {
  metricKey: string
  displayName: string
  unit: string
  records: RawRecordDto[]
}

/** plugin.detail.raw：available 为空表示这个插件从没上报过数据 */
export interface PluginRawDto {
  groups: PluginRawGroupDto[]
  availableFrom: string | null
  availableTo: string | null
}

/** 一个自动刷新周期选项（M5d）。标签由 Kotlin 侧给出，前端不维护对照表 */
export interface RefreshOptionDto {
  name: string
  label: string
}

export interface CollectionSettingsDto {
  /** RefreshInterval 枚举名 */
  interval: string
  supportsAutoRefresh: boolean
  options: RefreshOptionDto[]
}

export interface CaptureSettingsDto {
  available: boolean
  pauseOnScreenOff: boolean
}

/** 一项系统能力自检结果（M9） */
export interface NativeStatusItemDto {
  /** 稳定键（exact_alarm / notification / accessibility / lsposed 等） */
  key: string
  title: string
  description: string
  granted: boolean
  /** 缺了会彻底失效的项在界面上优先提示 */
  required: boolean
  /** 附加说明，如 LSPosed 最近一次上报时间 */
  detail: string | null
}

/** `app.native.status` 的返回结构（M9）；available=false 时 items 为空 */
export interface NativeStatusDto {
  available: boolean
  items: NativeStatusItemDto[]
}

/** 一条运行日志（M5d）。time 为 epoch 毫秒，前端按本地时区格式化 */
export interface LogRecordDto {
  id: number
  level: string
  tag: string
  location: string
  message: string
  time: number
}

export interface LogPageDto {
  records: LogRecordDto[]
  /** 库内总量（不随筛选变化），与 Compose 口径一致 */
  total: number
  hasMore: boolean
  exportAvailable: boolean
}

/**
 * 插件网页入口（M7）。
 *
 * `available=false` 不是错误：说明插件没有 `web/index.html`，前端回落到
 * M6 的节点协议渲染。`message` 给出人类可读的原因（未安装、页面过大等）。
 */
export interface PluginWebPageDto {
  available: boolean
  entry: string | null
  html: string | null
  /** 非空表示页面是外部网址（manifest 或 surface 运行时钩子），iframe 不挂 sandbox、无桥 */
  external: string | null
  message: string | null
  /** 查询用途；缺省按 view 处理 */
  purpose?: 'view' | 'surface'
  /** 页面所属账号实例；默认实例为空串 */
  instanceId?: string
  /** surface 解析快照 ID；view 与无页面时为 null */
  resolutionId: string | null
  /** 解析出的具体 origin；无外部页面时为空 */
  origin: string | null
  /** skin 元数据（M3 起使用） */
  skin: { declarationDigest: string | null } | null
  /** 沉浸页声明（M8）：宿主外框视觉与控件位置；未声明或非 surface 时为 null */
  surface: SurfaceDeclarationDto | null
}

/**
 * `plugin.web.config`：插件运行期配置（M7）。
 *
 * `config` 是插件 `webConfig(instanceId)` 返回的任意 JSON 值，宿主注入插件
 * iframe 的 init 消息；未实现、未信任、超时、超 64 KiB 或执行失败都是 null。
 */
export interface PluginWebConfigDto {
  config: unknown
}

/** `surface.effects` / `surface.chrome` 的下发形态，字段全部可选 */
export interface SurfaceDeclarationDto {
  effects?: {
    /** 控件背景模糊（px），0–24 */
    blur?: number | null
    /** 页面外框圆角（px），0–32 */
    radius?: number | null
    /** 控件主题色，`#RRGGBB` */
    accent?: string | null
  } | null
  chrome?: {
    collapse?: SurfacePlacementDto | null
    close?: SurfacePlacementDto | null
  } | null
}

/** 控件位置；`hidden` 表示不渲染该按钮 */
export type SurfacePlacementDto =
  | 'top-right'
  | 'top-left'
  | 'bottom-right'
  | 'bottom-left'
  | 'hidden'

/** 宿主代理网络请求的结果（M7）；非 2xx 仍是 ok=true，HTTP 状态是业务信息 */
export interface HttpFetchResultDto {
  ok: boolean
  status: number
  headers: Record<string, string>
  body: string
  bodyBase64: string | null
  error: string | null
}

/** 本地代理端口状态（M7b） */
export interface PluginProxyStatusDto {
  available: boolean
  enabled: boolean
  running: boolean
  host: string
  /** 配置端口；0 表示随机 */
  port: number
  /** 实际监听端口；未运行为 0 */
  actualPort: number
  /** 供插件拼接 `/fetch` 的基地址；未运行为 null */
  baseUrl: string | null
  remote: boolean
  remoteConfirmed: boolean
  requiresConfirmation: boolean
  ipAllowlist: string[]
  message: string | null
}

/** 单个插件的代理令牌（M7b） */
export interface PluginProxyTokenDto {
  pluginId: string
  token: string
}

/** 一条出站请求审计（M7b）；time 为 epoch 毫秒 */
export interface PluginProxyAuditEntryDto {
  time: number
  pluginId: string
  method: string
  url: string
  status: number
  ok: boolean
  error: string | null
}

/** 插件白名单：manifest 原值 / 覆盖值 / 生效值（M7b） */
export interface PluginProxyAllowlistDto {
  pluginId: string
  manifest: string[]
  override: string[] | null
  effective: string[]
  overridden: boolean
}

/** 一条后台任务（`app.tasks`，S1） */
export interface BackgroundTaskDto {
  id: number
  title: string
  detail: string
  startedAt: number
  finishedAt: number | null
  running: boolean
  error: string | null
}

/** `app.tasks` 的返回结构 */
export interface BackgroundTasksDto {
  tasks: BackgroundTaskDto[]
}

/** 可被规则引用的数据源（S3） */
export interface RuleSourceOptionDto {
  key: string
  displayName: string
  /** MetricBucket 枚举名 */
  bucket: string
  unit: string
  isCustom: boolean
  isPlugin: boolean
}

/** 规则列表中的一行（S3） */
export interface RuleRowDto {
  id: number
  sourceKey: string
  sourceName: string
  bucket: string
  conditionSummary: string
  scheduleSummary: string
  todayCount: number | null
  enabled: boolean
}

export interface RuleAppGroupDto {
  packageName: string
  appLabel: string
  todayTotal: number
  rules: RuleRowDto[]
}

/** `rules.page` 的返回结构 */
export interface RulesPageDto {
  listenerEnabled: boolean
  captureEnabled: boolean
  ruleCount: number
  enabledCount: number
  sources: RuleSourceOptionDto[]
  groups: RuleAppGroupDto[]
}

/** 规则编辑页「选择应用」的候选 */
export interface RuleAppDto {
  key: string
  label: string
  detail: string
}

/** `rules.edit` 的返回：编辑页初值 */
export interface RuleEditDto {
  id: number
  packageName: string
  appLabel: string
  sourceKey: string
  bucket: string
  includeKeywords: string
  excludeKeywords: string
  timeRegex: string
  windows: WindowDto[]
  startDate: string
  endDate: string
  repeatType: string
  weekdays: number[]
  anchorDay: number
  anchorMonth: number
  dailyOnce: boolean
  enabled: boolean
  sources: RuleSourceOptionDto[]
  apps: RuleAppDto[]
  warning: string | null
}

/** `rules.save` 的入参 */
export interface RuleSaveRequestDto {
  id: number
  packageName: string
  sourceKey: string
  bucket: string
  includeKeywords: string
  excludeKeywords: string
  timeRegex: string
  windows: WindowDto[]
  startDate: string
  endDate: string
  repeatType: string
  weekdays: number[]
  anchorDay: number
  anchorMonth: number
  dailyOnce: boolean
  enabled: boolean
}

export interface RuleSaveResultDto {
  ok: boolean
  ruleId: number | null
  message: string | null
}

export interface RuleSourceCreateResultDto {
  ok: boolean
  message: string | null
}

export interface RulePermissionsDto {
  listenerEnabled: boolean
  captureEnabled: boolean
  channelReady: boolean
}

/** 一条原始流水（1.2，通知源调试）；matchedSources 为空表示未命中 */
export interface NoticeRawDto {
  packageName: string
  title: string
  text: string
  matchedSources: string
  /** epoch 毫秒，前端按本地时区格式化 */
  postedAt: number
}

/** `notice.debug.page`：两条采集通道的授权状态 + 最近流水 */
export interface NoticeDebugPageDto {
  listenerEnabled: boolean
  accessibilityEnabled: boolean
  raws: NoticeRawDto[]
}

/** `notice.match.test` 的结果；message 可直接展示 */
export interface NoticeMatchResultDto {
  packageName: string
  content: string
  matchedSources: string[]
  message: string
}

/** `app.ipc.debug`：available=false 时 lines 为空（当前平台没有 IPC 双通道） */
export interface IpcDebugDto {
  available: boolean
  lines: string[]
}

/** 趋势页（S4）：某天的得分与完成率 */
export interface TrendDayDto {
  date: string
  score: number
  completion: number
}

export interface TrendSummaryDto {
  totalScore: number
  averageScore: number
  averageCompletion: number
  perfectDays: number
}

/** 单个任务在区间内的达成率与连击 */
export interface TrendTaskDto {
  id: number
  title: string
  enabled: boolean
  completedDays: number
  totalDays: number
  rate: number
  currentStreak: number
  bestStreak: number
}

export interface ScreenTimeDayDto {
  date: string
  minutes: number
}

export interface ScreenTimeAppDto {
  packageName: string
  label: string
  minutes: number
}

/** `trend.page` 的屏幕时长块；null 表示当前平台没有该能力 */
export interface TrendScreenTimeDto {
  hasPermission: boolean
  todayMinutes: number
  weekMinutes: number
  weekDaily: ScreenTimeDayDto[]
  appUsage: ScreenTimeAppDto[]
}

export interface TrendPageDto {
  range: string
  summary: TrendSummaryDto
  daily: TrendDayDto[]
  tasks: TrendTaskDto[]
  screenTime: TrendScreenTimeDto | null
}

/** 指标页（S5）：一行指标的当天读数 */
export interface MetricItemDto {
  sourceKey: string
  metricKey: string | null
  displayName: string
  metricLabel: string
  unit: string
  valueText: string
  hasData: boolean
}

export interface MetricsGroupDto {
  name: string
  items: MetricItemDto[]
}

export interface MetricsPageDto {
  today: string
  summary: string
  groups: MetricsGroupDto[]
}

/** 提醒自检页（S5）：权限与任务 */
export interface RemindPermissionDto {
  key: string
  title: string
  description: string
  granted: boolean
  required: boolean
}

export interface RemindTaskDto {
  id: number
  title: string
  level: string
  threshold: number
}

export interface RemindStatusDto {
  permissions: RemindPermissionDto[]
  tasks: RemindTaskDto[]
}

export interface RemindActionResultDto {
  ok: boolean
  message: string
}

/** 资源卡：单条进程/分区占用 */
export interface SystemProcessUsageDto {
  label: string
  pid: number | null
  mb: number
  kind: 'app' | 'render' | 'gpu' | 'utility' | 'heap'
}

/** 资源卡：一次采样（内存单位 MB） */
export interface SystemUsageDto {
  platform: 'desktop' | 'android' | 'web'
  totalMb: number
  appMb: number
  renderMb: number
  gpuMb: number
  cpuPercent: number | null
  heapUsedMb: number | null
  heapMaxMb: number | null
  threads: number | null
  uptimeSec: number
  sampledAt: number
  processes: SystemProcessUsageDto[]
}

/** 资源卡：一次清理的结果 */
export interface SystemTrimResultDto {
  supported: boolean
  beforeMb: number
  afterMb: number
  freedMb: number
  actions: string[]
  note?: string
}

/** 同步通道：WebDAV 或 Cloudflare Worker + R2。 */
export type SyncChannel = 'webdav' | 'cloudflare'

/** 多设备同步状态与配置（密码/令牌只回 hasXxx，不返回明文）。 */
export interface SyncStatusDto {
  channel: SyncChannel
  url: string
  user: string
  hasPassword: boolean
  cfEndpoint: string
  cfSpace: string
  hasToken: boolean
  auto: boolean
  intervalHours: number
  deviceId: string
  lastAt: string
  lastResult: string
  lastStats: unknown
  /** 本机同步范围，逗号分隔：core / pluginConfig / pluginData / pluginPackages / pluginDatasets */
  scopes: string
}

/** 写配置 / 测试连接的入参；省略字段表示沿用已保存值。 */
export interface SyncConfigPatch {
  channel?: SyncChannel
  url?: string
  user?: string
  /** 空串表示清除 */
  password?: string
  cfEndpoint?: string
  cfSpace?: string
  /** 空串表示清除 */
  cfToken?: string
  auto?: boolean
  intervalHours?: number
  /** 本机同步范围，逗号分隔；不传表示不改 */
  scopes?: string
}

/** 备份条目（不含快照本体，只用于列表展示）。 */
export interface SyncBackupDto {
  id: string
  createdAt: number
  schema: number
  deviceId: string
  /** manual：用户手动备份；auto：恢复前的安全快照 */
  source: string
  /** 压缩后字节数 */
  size: number
}

/** 备份列表。 */
export interface SyncBackupListDto {
  backups: SyncBackupDto[]
}

/** 恢复结果；cancelled 为用户在选择文件时取消。 */
export interface SyncRestoreResultDto {
  rows?: number
  cancelled?: boolean
  /** 本地恢复时写入的安全备份路径 */
  path?: string
  size?: number
  /** 本地备份文件名 / `.lbbackup.zip` 名称 */
  name?: string
  backupName?: string
  /** `.lbbackup.zip` 恢复：已校验暂存，重启后生效 */
  staged?: boolean
  restartRequired?: boolean
  schema?: number
  blobsRestored?: number
  /** 备份内含凭据等敏感数据 */
  containsSecrets?: boolean
}

/** 任务编排（Workflow）的触发条件 */
export interface WorkflowTriggerDto {
  /** 触发序号（保存时按数组下标重排），「且」模式用它记录本轮满足情况 */
  id: number
  /** TIME 指定时间 / JOB_START 某任务开始 / JOB_END 某任务结束 */
  type: string
  /** 当日第几分钟（0..1439） */
  timeMinute: number
  /** ONCE / DAILY / WORKDAY / HOLIDAY / CUSTOM_WEEKDAYS */
  repeatType: string
  /** 自定义星期：1=周一 … 7=周日 */
  weekdays: number[]
  /** 只执行一次时的日期 yyyy-MM-dd */
  date: string
  /** 事件触发引用的任务 id */
  refJobId: number
}

/** 任务编排的执行项：插件采集/同步 或 调用插件动作 */
export interface WorkflowActionDto {
  /** COLLECT 采集/同步 / ACTION 调用插件动作 */
  type: string
  pluginId: string
  instanceId: string
  actionId: string
  value: string
  title: string
}

export interface WorkflowJobDto {
  id: number
  name: string
  enabled: boolean
  /** ANY 任一触发 / ALL 全部触发 */
  matchMode: string
  triggers: WorkflowTriggerDto[]
  actions: WorkflowActionDto[]
  /** 开始提醒档位，与 RemindLevel.code 一致 */
  remindLevel: number
  finishRemindLevel: number
}

export interface WorkflowRunDto {
  id: number
  jobId: number
  jobName: string
  triggerKind: string
  startedAt: number
  finishedAt: number | null
  status: string
  message: string
}

export interface WorkflowPluginActionDto {
  id: string
  name: string
}

export interface WorkflowInstanceOptionDto {
  instanceId: string
  label: string
}

export interface WorkflowPluginOptionDto {
  pluginId: string
  displayName: string
  trusted: boolean
  instances: WorkflowInstanceOptionDto[]
  /** manifest `actions` 声明的动作目录；为空时编辑页允许手填动作 ID */
  actions: WorkflowPluginActionDto[]
}

export interface WorkflowPageDto {
  jobs: WorkflowJobDto[]
  runs: WorkflowRunDto[]
  plugins: WorkflowPluginOptionDto[]
}

export interface WorkflowSaveResultDto {
  ok: boolean
  jobId: number
  message: string
}

export interface WorkflowRunResultDto {
  ok: boolean
  message: string
}

/** 页面读取规格（阶段 4）：宿主只执行声明式选择器，不接受任意 JS */
export interface SurfaceReadSpec {
  /** 条目选择器；缺省为 body（只读取一份） */
  selector?: string
  /** 最多返回多少条，默认 20，上限 100 */
  limit?: number
  /** 先等该节点出现再读取，最多 3s */
  waitFor?: string
  /** 字段名 → 取值方式；attr 仅允许 href/src/title/alt/datetime/data-* */
  fields: Record<string, { selector?: string; attr?: string }>
}

/** 读取结果的一条记录 */
export type SurfaceReadItem = Record<string, string | null>

/** 方法名 → 参数 / 返回值。新增桥方法时先改这里，再改 Kotlin 侧。 */
export interface BridgeMethods {
  'app.info': { params: undefined; result: AppInfoDto }
  /** 重启应用/重新装配核心（本地备份恢复暂存后使用） */
  'app.restart': { params: undefined; result: { restarting: boolean } }
  /** 后台任务快照（S1）：任务指示环与任务列表 */
  'app.tasks': { params: undefined; result: BackgroundTasksDto }
  /** 取消一个后台任务：只置标志，任务在下一个检查点退出 */
  'app.task.cancel': { params: { taskId: number }; result: { ok: boolean } }
  'settings.get': { params: { key: string }; result: string | null }
  'settings.set': { params: { key: string; value: string }; result: void }
  'network.diagnose': {
    params: {
      kind: 'dns' | 'http'
      pluginId: string
      host?: string
      url?: string
    }
    result: {
      ok: boolean
      kind: 'dns' | 'http'
      durationMs: number
      status?: number
      addressCount?: number
      errorKind?: string
      profileId?: string
      profileRevision?: number
      mode?: string
    }
  }
  /**
   * 系统级后台音频（Android）：播放真源在原生 Media3 前台服务。
   *
   * 桌面壳没有这些方法，前端探测失败后回落到 `HTMLAudioElement`。
   * `media.state` 事件以 `{status,positionMs,durationMs,title,artist,artworkUrl,error}`
   * 的形式推给 Web，浮标与卡片只读同一份 store。
   */
  'media.native.available': { params: undefined; result: boolean }
  'media.native.play': {
    params: {
      /** 原生侧按插件白名单复核地址，缺失会被拒绝 */
      pluginId: string
      /** 状态事件携带此值，防止旧会话回包改写新播放 */
      sessionId?: string
      url: string
      title: string
      artist?: string
      artworkUrl?: string
      startAtMs?: number
      autoplay?: boolean
    }
    result: boolean
  }
  'media.native.pause': { params: undefined; result: boolean }
  'media.native.resume': { params: undefined; result: boolean }
  'media.native.stop': { params: undefined; result: boolean }
  'media.native.seek': { params: { positionMs: number }; result: boolean }
  /** 多设备同步：读取配置与上次结果 */
  'sync.config.get': { params: undefined; result: SyncStatusDto }
  /** 多设备同步：写配置；password/cfToken 为空串表示清除 */
  'sync.config.set': { params: SyncConfigPatch; result: SyncStatusDto }
  'sync.status': { params: undefined; result: SyncStatusDto }
  /** 只做连通性与鉴权校验，不写远端 */
  'sync.test': {
    params: Pick<SyncConfigPatch, 'channel' | 'url' | 'user' | 'password' | 'cfEndpoint' | 'cfSpace' | 'cfToken'>
    result: { message: string }
  }
  /** 立即同步一次；conflictItems 为冲突行的简要标识（最多 20 条） */
  'sync.run': {
    params: undefined
    result: {
      rows: number
      conflicts: number
      deleted: number
      devices: number
      at: number
      conflictItems?: string[]
    }
  }
  /** 备份当前状态到云端（最多保留 10 份） */
  'sync.backup': { params: undefined; result: SyncBackupListDto }
  /** 列出云端备份 */
  'sync.backups.list': { params: undefined; result: SyncBackupListDto }
  /** 从云端备份恢复 */
  'sync.restore': { params: { id: string }; result: SyncRestoreResultDto }
  /** 本地备份：弹系统保存对话框 */
  'sync.backup.local': { params: undefined; result: SyncRestoreResultDto }
  /** 本地恢复：弹系统文件选择对话框 */
  'sync.restore.local': { params: undefined; result: SyncRestoreResultDto }
  /** 资源卡：自身内存占用采样 */
  'system.usage': { params: undefined; result: SystemUsageDto }
  /** 资源卡：回收工作集（Android 触发 GC） */
  'system.trim': { params: undefined; result: SystemTrimResultDto }
  'panel.list': { params: undefined; result: PanelListDto }
  'panel.tab.create': { params: { name: string }; result: { tabId: string } }
  'panel.tab.rename': { params: { tabId: string; name: string }; result: boolean }
  'panel.tab.delete': { params: { tabId: string }; result: boolean }
  'panel.tab.move': { params: { tabId: string; to: number }; result: boolean }
  'panel.tab.enabled': { params: { tabId: string; enabled: boolean }; result: boolean }
  'panel.overview': { params: { tabId: string }; result: PanelOverviewDto }
  'panel.metric.sources': { params: undefined; result: MetricSourceDto[] }
  'panel.card.add': {
    params: {
      tabId: string
      type: string
      sourceKey?: string
      metricKey?: string
      instanceId?: string
      configJson?: string
    }
    result: CardAddResultDto
  }
  'panel.card.delete': { params: { tabId: string; cardId: string }; result: boolean }
  'panel.card.enabled': { params: { cardId: string; enabled: boolean }; result: boolean }
  'panel.card.move': { params: { tabId: string; cardId: string; to: number }; result: boolean }
  'panel.card.moveTab': {
    params: { cardId: string; fromTabId: string; toTabId: string }
    result: boolean
  }
  'panel.card.config': {
    params: { tabId: string; cardId: string; configJson: string }
    result: boolean
  }
  /** 指标卡换源（S2）：保留卡片位置，只改绑定 */
  'panel.card.rebind': {
    params: {
      tabId: string
      cardId: string
      sourceKey: string
      metricKey?: string | null
      instanceId?: string
    }
    result: boolean
  }
  /** 页签删空或全隐藏时恢复默认（S2） */
  'panel.tab.restore': { params: undefined; result: boolean }
  'panel.task.get': { params: { taskId: number }; result: TaskDto }
  'panel.task.save': { params: { task: TaskDto }; result: { taskId: number } }
  'panel.task.delete': { params: { taskId: number }; result: boolean }
  'panel.task.enabled': { params: { taskId: number; enabled: boolean }; result: boolean }
  'panel.task.markDone': { params: { taskId: number }; result: TaskMarkResultDto }
  'panel.task.reevaluate': { params: undefined; result: TaskReevaluateResultDto }
  'panel.task.sources': { params: undefined; result: TaskSourceDto[] }
  'panel.rule.list': { params: undefined; result: RuleGroupDto[] }
  'panel.chart.data': { params: { tabId: string }; result: Record<string, ChartCardDataDto> }
  'panel.chart.sources': { params: undefined; result: ChartSourceDto[] }
  'panel.widget.list': { params: undefined; result: PluginWidgetDto[] }
  'panel.widget.tree': {
    params: { pluginId: string; widgetId: string; instanceId?: string }
    result: { root: PluginNodeDto | null }
  }
  /** 插件顶栏/通知卡片：只调用已信任插件的 headerUi */
  'plugin.header.list': {
    params: { pluginIds?: string[] }
    result: { cards: PluginHeaderCardDto[] }
  }
  /** 宿主级入口：进入插件的全屏 Surface（由宿主处理，不回传插件） */
  'surface.enter': {
    params: {
      pluginId: string
      instanceId?: string
      /** 站内位置；宿主只登记，真正拼地址在 plugin.web.page */
      route?: string
    }
    result: SurfaceEnterResultDto
  }
  /**
   * 在独立原生容器中打开第三方站点（阶段 1，仅 Android 壳实现）。
   *
   * 地址来自 `plugin.web.page` 的解析结果，宿主会再按插件 manifest 的
   * `httpAllowlist` 复核一遍；桌面端与浏览器返回「未知桥方法」，调用方回退 iframe。
   */
  'surface.container.open': {
    params: {
      pluginId: string
      instanceId?: string
      url: string
      resolutionId?: string
      sessionId?: string
      /** 已存在会话的宿主令牌（复用时可回传） */
      surfaceId?: string
    }
    result: {
      accepted: boolean
      sessionId?: string
      embedded?: boolean
      reused?: boolean
      /** 宿主生成且永不复用的会话令牌 */
      surfaceId?: string
    }
  }
  /** 宿主主动关闭独立站点容器；不传 surfaceId 时作用于当前前台会话；幂等 */
  'surface.container.close': {
    params: { surfaceId?: string; sessionId?: string } | undefined
    result: { finished: boolean; closed?: boolean }
  }
  /** 折叠：收起指定会话（缺省当前前台）、保留会话（桌面端最小化窗口，恢复时复用） */
  'surface.container.minimize': {
    params: { surfaceId?: string; sessionId?: string } | undefined
    result: { minimized: boolean }
  }
  /** 恢复指定折叠会话（多开时按 surfaceId 切换前台） */
  'surface.container.show': {
    params: { surfaceId: string; sessionId?: string }
    result: { ok: boolean; surfaceId?: string }
  }
  /**
   * 沉浸页本地 CA 的查看 / 安装 / 卸载（仅 Windows 桌面壳实现）。
   *
   * ECH MITM 代理要用每设备 CA 重新签发叶子证书，浏览器必须信任它；
   * 安装与卸载只由用户在设置页显式触发，宿主不会自动写入根证书存储。
   */
  'surface.cert.status': {
    params: undefined
    result: SurfaceCertStatusDto
  }
  'surface.cert.install': {
    params: undefined
    result: SurfaceCertStatusDto
  }
  'surface.cert.uninstall': {
    params: undefined
    result: SurfaceCertStatusDto
  }
  /**
   * 宿主读取当前站点页面的结构化信息（阶段 4）。
   *
   * 只接受声明式规格：选择器 + 字段映射，脚本由宿主生成；只读、按分钟限流、
   * 结果限 64 KB。无容器或限流时返回 READ_UNAVAILABLE。
   */
  'surface.read': {
    params: { spec: SurfaceReadSpec }
    result: { ok: boolean; data?: SurfaceReadItem[]; error?: string }
  }
  /** 沉浸页地址配置（宿主统一）：读写用户填写的局域网地址与测速开关 */
  'surface.config.get': {
    params: { pluginId: string }
    result: SurfaceConfigDto
  }
  'surface.config.set': {
    params: {
      pluginId: string
      urls: string[]
      preferFastest: boolean
      backBehavior: 'minimize' | 'close'
    }
    result: SurfaceConfigDto
  }
  /** 立即探测全部候选地址（TCP 连接，不发送应用层请求） */
  'surface.probe': {
    params: { pluginId: string }
    result: SurfaceProbeDto
  }
  /** Android 常驻通知开关：由 Web 壳拦截处理，桌面不调用 */
  'app.statusNotification.set': {
    params: { enabled: boolean }
    result: { ok: boolean }
  }
  'plugin.action': {
    params: { pluginId: string; actionId: string; value?: string; instanceId?: string }
    result: ActionResultDto
  }
  /** 把输入投给插件的会话源（chat composer，M6） */
  'plugin.session.submit': {
    params: { pluginId: string; key: string; text: string; instanceId?: string }
    result: ActionResultDto
  }
  /** 插件网页入口（M7）；没有入口时 available=false，前端回落节点协议 */
  'plugin.web.page': {
    params: {
      pluginId: string
      instanceId?: string
      purpose?: 'view' | 'surface'
      /** 站内位置（卡片的 launchRoute）；为空表示首页，旧宿主忽略此字段 */
      route?: string
    }
    result: PluginWebPageDto
  }
  /** 插件运行期配置（M7）：宿主带 1500ms 超时调用 `webConfig(instanceId)` */
  'plugin.web.config': {
    params: { pluginId: string; instanceId?: string }
    result: PluginWebConfigDto
  }
  /**
   * 激活一次 surface 解析对应的皮肤注入（M3）。
   *
   * 只接受 `resolutionId`：地址、脚本与授权都由宿主按快照核对，前端不能指定。
   * 即使插件没有皮肤，也要调用一次以走同一道原生导航门。
   */
  'surface.skin.set': {
    params: { resolutionId: string }
    result: SurfaceSkinSetDto
  }
  /** 失效并移除皮肤注册；不传 resolutionId 表示清理全部（主文档刷新后自检） */
  'surface.skin.clear': {
    params?: { resolutionId?: string }
    result: SurfaceSkinClearDto
  }
  /** 查询当前快照的皮肤授权，详情页也用它展示/撤销（M5） */
  'surface.skin.auth.status': {
    params: { pluginId: string; resolutionId?: string }
    result: SkinAuthStatusDto
  }
  /** 为用户确认过的具体站点写入授权（须与快照逐字段匹配） */
  'surface.skin.auth.grant': {
    params: { resolutionId: string }
    result: SkinAuthGrantDto
  }
  'surface.skin.auth.list': {
    params: { pluginId: string }
    result: SkinAuthListDto
  }
  /** 撤销全部授权，或只撤销指定 origin */
  'surface.skin.auth.revoke': {
    params: { pluginId: string; origin?: string }
    result: SkinAuthRevokeDto
  }
  /** 数据共享授权总览：当前插件的 provider 声明与 consumer 依赖 */
  'plugin.dataset.auth.list': {
    params: { pluginId: string }
    result: DatasetAuthListDto
  }
  /** 用户确认后写入一条读取授权（绑定 provider 声明摘要与账号实例） */
  'plugin.dataset.auth.grant': {
    params: {
      consumerPluginId: string
      providerPluginId: string
      providerInstanceId?: string
      datasetKey: string
      schemaVersion: number
    }
    result: DatasetAuthGrantResultDto
  }
  /** 撤销一条具体授权 */
  'plugin.dataset.auth.revoke': {
    params: {
      consumerPluginId: string
      providerPluginId: string
      providerInstanceId?: string
      datasetKey: string
      schemaVersion: number
    }
    result: { revoked: number }
  }
  /** 撤销该插件作为 consumer / provider 的全部授权 */
  'plugin.dataset.auth.revokeAll': {
    params: { pluginId: string }
    result: { asConsumer: number; asProvider: number }
  }
  /** 清空某个 provider 的单个数据集（不影响其他数据集/插件） */
  'plugin.dataset.clear': {
    params: { providerPluginId: string; datasetKey: string }
    result: { cleared: number }
  }
  /** 代 iframe 发请求（M7）；pluginId 由宿主前端强制填写 */
  'http.fetch': {
    params: {
      pluginId: string
      instanceId?: string
      url: string
      method?: string
      headers?: Record<string, string>
      body?: string
      timeoutMs?: number
    }
    result: HttpFetchResultDto
  }
  /** 本地代理端口（M7b） */
  'plugin.proxy.status': { params: undefined; result: PluginProxyStatusDto }
  'plugin.proxy.configure': {
    params: {
      enabled: boolean
      host?: string
      port?: number
      remoteConfirmed?: boolean
      ipAllowlist?: string[]
    }
    result: PluginProxyStatusDto
  }
  'plugin.proxy.token': {
    params: { pluginId: string; rotate?: boolean }
    result: PluginProxyTokenDto
  }
  'plugin.proxy.audit': {
    params: { limit?: number }
    result: PluginProxyAuditEntryDto[]
  }
  'plugin.proxy.allowlist': {
    params: { pluginId: string }
    result: PluginProxyAllowlistDto
  }
  'plugin.proxy.allowlist.set': {
    params: { pluginId: string; entries?: string[]; reset?: boolean }
    result: PluginProxyAllowlistDto
  }
  'plugin.list': { params: undefined; result: PluginListDto }
  'plugin.page': { params: undefined; result: PluginPageDto }
  'plugin.install': { params: undefined; result: PluginInstallResultDto }
  'plugin.overwrite': { params: { confirm: boolean }; result: boolean }
  'plugin.trust': { params: { archiveName: string }; result: boolean }
  'plugin.deletePending': { params: { archiveName: string }; result: boolean }
  'plugin.enabled': { params: { pluginId: string; enabled: boolean }; result: boolean }
  'plugin.uninstall': { params: { pluginId: string; clearData: boolean }; result: boolean }
  'plugin.clearData': { params: { pluginId: string }; result: boolean }
  'plugin.sync': { params: { pluginId: string; instanceId?: string }; result: ActionResultDto }
  'plugin.auth': {
    params: {
      pluginId: string
      instanceId?: string
      intent: string
      values?: Record<string, string>
    }
    result: LoginUiDto
  }
  'plugin.detail': {
    params: { pluginId: string; instanceId?: string }
    result: PluginDetailDto
  }
  'plugin.detail.raw': {
    params: { pluginId: string; instanceId?: string; from?: string | null; to: string }
    result: PluginRawDto
  }
  /** 账号实例：列表 / 新建 / 改名 / 软删 */
  'plugin.instance.list': {
    params: { pluginId: string }
    result: { instances: PluginInstanceDto[] }
  }
  'plugin.instance.create': {
    params: { pluginId: string; label?: string }
    result: PluginInstanceDto
  }
  'plugin.instance.rename': {
    params: { pluginId: string; instanceId: string; label: string }
    result: boolean
  }
  'plugin.instance.delete': {
    params: { pluginId: string; instanceId: string }
    result: boolean
  }
  /** 插件详情区块顺序（S2）：默认 / 自定义 */
  'plugin.detail.order.get': {
    params: { pluginId: string }
    result: { mode: string; order: string[] }
  }
  'plugin.detail.order.set': {
    params: { pluginId: string; mode: string; order?: string }
    result: boolean
  }
  'settings.collection': { params: undefined; result: CollectionSettingsDto }
  'settings.collection.set': { params: { interval: string }; result: boolean }
  'settings.capture': { params: undefined; result: CaptureSettingsDto }
  'settings.capture.set': { params: { pauseOnScreenOff: boolean }; result: boolean }
  'app.icon': { params: undefined; result: { dataUri: string | null } }
  /** 系统能力自检（M9）：通知、通知使用权、无障碍、LSPosed 等 */
  'app.native.status': { params: undefined; result: NativeStatusDto }
  /** 跳某项对应的系统设置页；不支持跳转的项返回 false */
  'app.native.open': { params: { key: string }; result: boolean }
  /** 数据源状态卡「去授权」（M9） */
  'panel.sourceHealth.open': { params: { actionKey: string }; result: boolean }
  'log.page': {
    params: { level?: string | null; query?: string | null; limit: number; offset: number }
    result: LogPageDto
  }
  'log.export': {
    params: { level?: string | null; query?: string | null }
    result: ActionResultDto
  }
  /** 把一段文本交给平台保存/分享（主题包导出等大文本，避开剪贴板长度限制） */
  'text.export': {
    params: { fileName: string; mimeType: string; content: string }
    result: boolean
  }
  'log.clear': { params: undefined; result: ActionResultDto }
  /** 规则页（S3）：列表、应用候选、启停、删除、清空今日、授权重检 */
  'rules.page': { params: undefined; result: RulesPageDto }
  'rules.apps': { params: undefined; result: RuleAppDto[] }
  'rules.toggle': { params: { id: number; enabled: boolean }; result: boolean }
  'rules.delete': { params: { id: number }; result: boolean }
  'rules.clearToday': { params: undefined; result: boolean }
  'rules.permissions.refresh': { params: undefined; result: RulePermissionsDto }
  /** 规则编辑页（S3）：初值与保存、新建自建数据源 */
  'rules.edit': { params: { ruleId: number; packageName?: string }; result: RuleEditDto }
  'rules.save': { params: { rule: RuleSaveRequestDto }; result: RuleSaveResultDto }
  'rules.source.create': {
    params: { name: string; bucket?: string }
    result: RuleSourceCreateResultDto
  }
  /** 趋势页（S4）：区间报表与屏幕时长 */
  'trend.page': { params: { range?: string }; result: TrendPageDto }
  /** 指标页（S5） */
  'metrics.page': { params: undefined; result: MetricsPageDto }
  'metrics.create': { params: { name: string; bucket?: string }; result: boolean }
  /** 提醒自检页（S5）：权限状态与测试动作 */
  'remind.status': { params: undefined; result: RemindStatusDto }
  'remind.test': {
    params: { action: string; level?: string; taskId?: number }
    result: RemindActionResultDto
  }
  /** 通知源调试（1.2）：授权状态 + 最近原始流水 */
  'notice.debug.page': { params: { limit?: number }; result: NoticeDebugPageDto }
  'notice.raw.clear': { params: undefined; result: boolean }
  /** 用给定文本跑该应用启用规则的匹配测试，不写库 */
  'notice.match.test': {
    params: { packageName: string; content: string }
    result: NoticeMatchResultDto
  }
  /** IPC 双通道自检（1.2）：action 取 status / write / queue */
  'app.ipc.debug': { params: { action?: string }; result: IpcDebugDto }
  /**
   * 扫码（QCBookLog M1）：打开平台扫码界面。
   * 连续模式下命中后不关闭，完成时返回最后一个码；取消时 code 为 null。
   * 权限被拒时宿主抛错，错误信息以 PERMISSION_DENIED: 开头。
   */
  'barcode.scan': { params: { continuous?: boolean }; result: BarcodeScanResultDto }
  /** 任务编排：列表 + 最近运行 + 可选插件 */
  'workflow.page': { params: undefined; result: WorkflowPageDto }
  'workflow.get': { params: { id: number }; result: WorkflowJobDto | null }
  'workflow.save': { params: { job: WorkflowJobDto }; result: WorkflowSaveResultDto }
  'workflow.delete': { params: { id: number }; result: boolean }
  'workflow.enabled': { params: { id: number; enabled: boolean }; result: boolean }
  'workflow.run': { params: { id: number }; result: WorkflowRunResultDto }
}

export type BridgeMethod = keyof BridgeMethods
