import type {
  BridgeMethod,
  BridgeMethods,
  ChartCardDataDto,
  ChartModelDto,
  ChartSeriesDto,
  ChartSourceDto,
  LoginUiDto,
  MetricSourceDto,
  PanelCardDto,
  PanelListDto,
  PanelOverviewDto,
  PanelTabDto,
  PanelTaskRowDto,
  PendingPluginDto,
  PluginDetailDto,
  PluginHeaderCardDto,
  PluginInstallResultDto,
  PluginListDto,
  PluginNodeDto,
  PluginPageDto,
  PluginProxyAllowlistDto,
  PluginRawDto,
  PluginRowDto,
  PluginWidgetDto,
  RuleAppDto,
  RuleEditDto,
  RuleGroupDto,
  RuleRowDto,
  RuleSourceOptionDto,
  TaskDto,
  TaskSourceDto,
  TrendPageDto,
} from './types'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

/**
 * 宿主注入的原生桥。
 *
 * - 桌面（M2）：JCEF 注入 `window.cefQuery`，由本文件的适配器包成 `call/on`
 * - 安卓（M3）：`addJavascriptInterface` 注入 `window.lifeboardNative`
 * - 其它/浏览器调试：假数据兜底桥
 *
 * 两个壳的语义一致：`call` 是请求-响应，`on` 是宿主 → 前端推送（返回取消订阅函数）。
 */
interface NativeBridge {
  call(method: string, params?: unknown): Promise<unknown>
  on(event: string, handler: (payload: unknown) => void): () => void
}

declare global {
  interface Window {
    lifeboard?: NativeBridge
  }
}

export type Unsubscribe = () => void

/**
 * 浏览器调试用的内存页签表。
 *
 * 写操作在本次会话内生效（刷新页面回到初始值），只用于让页签管理
 * 在没有宿主时也能点得动；真实数据始终来自 Kotlin 侧。
 */
const mockTabs: PanelTabDto[] = [
  { tabId: 'builtin_panel', name: '面板', order: 0, isBuiltin: true, enabled: true, route: 'panel' },
  { tabId: 'builtin_rules', name: '规则', order: 1, isBuiltin: true, enabled: true, route: 'rules' },
  { tabId: 'builtin_trend', name: '趋势', order: 2, isBuiltin: true, enabled: true, route: 'trend' },
  { tabId: 'builtin_metrics', name: '指标', order: 3, isBuiltin: true, enabled: true, route: 'metrics' },
  { tabId: 'builtin_remind', name: '提醒', order: 4, isBuiltin: true, enabled: true, route: 'remind' },
  { tabId: 'builtin_notice', name: '通知源', order: 5, isBuiltin: true, enabled: true, route: 'notice' },
  { tabId: 'builtin_plugin', name: '插件', order: 6, isBuiltin: true, enabled: true, route: 'plugin' },
  { tabId: 'builtin_debug', name: '自检', order: 7, isBuiltin: true, enabled: true, route: 'debug' },
  { tabId: 'builtin_settings', name: '设置', order: 8, isBuiltin: true, enabled: true, route: 'settings' },
  { tabId: 'builtin_tasks', name: '任务', order: 9, isBuiltin: true, enabled: true, route: 'tasks' },
]
/** 本地日期（yyyy-MM-dd），与 Kotlin 侧 `Dates.todayString()` 同格式 */
function mockToday(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function mockCard(id: string, type: string, order: number, extra: Partial<PanelCardDto> = {}): PanelCardDto {
  return {
    cardId: id,
    type,
    tabId: 'builtin_panel',
    order,
    sourceKey: null,
    metricKey: null,
    instanceId: null,
    configJson: null,
    enabled: true,
    ...extra,
  }
}

/** 浏览器调试用的卡片与面板读数（会话内可增删改） */
const mockCardsByTab: Record<string, PanelCardDto[]> = {
  builtin_panel: [
    mockCard('mock_score', 'SCORE', 0),
    mockCard('mock_todo', 'TODO', 1),
    mockCard('mock_week', 'WEEK', 2),
    mockCard('mock_health', 'SOURCE_HEALTH', 3),
    mockCard('mock_metric', 'METRIC', 4, { sourceKey: 'BUILTIN_MANUAL' }),
    mockCard('mock_chart_line', 'CHART', 5, {
      configJson: JSON.stringify({
        v: 3,
        type: 'LINE',
        timeWindow: 30,
        showLegend: true,
        title: '每日得分趋势',
        density: 'COMFORTABLE',
        series: [
          { source: 'BUILTIN', metric: 'BUILTIN_DAILY_SCORE', label: '每日得分', unit: '分', axis: 'LEFT' },
        ],
      }),
    }),
    mockCard('mock_chart_ring', 'CHART', 6, {
      configJson: JSON.stringify({
        v: 3,
        type: 'RING',
        timeWindow: 7,
        showLegend: true,
        title: '屏幕使用',
        density: 'COMPACT',
        series: [
          { source: 'SCREEN_TIME', metric: 'DURATION_MINUTES', label: '屏幕使用', unit: '分钟', axis: 'LEFT' },
        ],
      }),
    }),
    // M7：iframe 插件卡，浏览器调试时直接可见，不必手动添加
    mockCard('mock_plugin_web', 'PLUGIN_WIDGET', 7, {
      configJson: JSON.stringify({ pluginId: 'demo', widgetId: 'overview' }),
    }),
  ],
}

/** 量纲 → 展示单位，与 Kotlin `MetricBucket.unit` 一致 */
const BUCKET_UNITS: Record<string, string> = {
  DURATION_MINUTES: '分钟',
  SLEEP_MINUTES: '分钟',
  STEPS: '步',
  COUNT: '',
  FLAG: '',
}

/** 浏览器调试用的任务源（内置 + 插件 + 自建） */
const mockTaskSources: TaskSourceDto[] = [
  {
    sourceKey: 'SCREEN_TIME',
    displayName: '屏幕使用',
    groupName: '原生',
    buckets: [{ name: 'DURATION_MINUTES', unit: '分钟', label: '时长' }],
  },
  {
    sourceKey: 'MANUAL',
    displayName: '手动打卡',
    groupName: '原生',
    buckets: [{ name: 'FLAG', unit: '', label: '完成情况' }],
  },
  {
    sourceKey: 'PLUGIN_mihealth:steps',
    displayName: '小米健康·步数',
    groupName: '插件',
    buckets: [{ name: 'STEPS', unit: '步', label: '步数' }],
  },
  {
    sourceKey: 'CUSTOM_3',
    displayName: '背单词',
    groupName: '自建',
    buckets: [{ name: 'FLAG', unit: '', label: '完成情况' }],
  },
]

/** 浏览器调试用的规则分组（应用 → 规则） */
const mockRuleGroups: RuleGroupDto[] = [
  {
    packageName: 'com.ss.android.lark',
    appLabel: '飞书',
    rules: [
      {
        id: 7,
        sourceName: 'SCREEN_TIME',
        bucketName: 'DURATION_MINUTES',
        summary: '每日 · 09:00–09:30',
        keywords: '打卡',
      },
    ],
  },
]

/** 任务编辑页的假任务；会话内可增删改 */
const mockTasks: TaskDto[] = [
  {
    id: 1,
    title: '读书 30 分钟',
    sourceKey: 'SCREEN_TIME',
    bucket: 'DURATION_MINUTES',
    threshold: 30,
    weight: 2,
    remindLevel: 'WEAK',
    doneRemindLevel: 'NONE',
    doneToastEnabled: true,
    windowOffsetMinutes: 5,
    ruleId: 0,
    timeSource: 'FOLLOW_RULE',
    enabled: true,
    schedule: {
      windows: [{ startMinute: 540, endMinute: 570 }],
      startDate: '',
      endDate: '',
      repeatType: 'DAILY',
      weekdays: [],
      anchorDay: 1,
      anchorMonth: 1,
    },
  },
  {
    id: 2,
    title: '步数 8000 步',
    sourceKey: 'PLUGIN_mihealth:steps',
    bucket: 'STEPS',
    threshold: 8000,
    weight: 3,
    remindLevel: 'STRONG',
    doneRemindLevel: 'NONE',
    doneToastEnabled: true,
    windowOffsetMinutes: 5,
    ruleId: 0,
    timeSource: 'FOLLOW_RULE',
    enabled: true,
    schedule: {
      windows: [{ startMinute: 0, endMinute: 1439 }],
      startDate: '',
      endDate: '',
      repeatType: 'DAILY',
      weekdays: [],
      anchorDay: 1,
      anchorMonth: 1,
    },
  },
  {
    id: 3,
    title: '背单词',
    sourceKey: 'CUSTOM_3',
    bucket: 'FLAG',
    threshold: 1,
    weight: 1,
    remindLevel: 'NONE',
    doneRemindLevel: 'NONE',
    doneToastEnabled: true,
    windowOffsetMinutes: 5,
    ruleId: 0,
    timeSource: 'FOLLOW_RULE',
    enabled: true,
    schedule: {
      windows: [{ startMinute: 1200, endMinute: 1260 }],
      startDate: '',
      endDate: '',
      repeatType: 'DAILY',
      weekdays: [],
      anchorDay: 1,
      anchorMonth: 1,
    },
  },
]

/** 模拟「采集器已有数据」的任务：手动完成会被拒绝（与 Kotlin 侧同语义） */
const mockHasMetric = new Set<number>([2])

/** 面板一行的初始值；之后由手动完成等动作就地修改 */
const mockTaskRows: PanelTaskRowDto[] = mockTasks.map((task, index) => ({
  taskId: task.id,
  title: task.title,
  enabled: task.enabled,
  completed: index === 2,
  value: index === 0 ? 40 : index === 1 ? 5600 : 1,
  threshold: task.threshold,
  weight: task.weight,
  unit: BUCKET_UNITS[task.bucket] ?? '',
  windowStartMinute: task.schedule.windows[0]?.startMinute ?? 0,
  windowEndMinute: task.schedule.windows[0]?.endMinute ?? 1439,
  currentStreak: index === 0 ? 12 : index === 1 ? 4 : 2,
  bestStreak: index === 0 ? 20 : index === 1 ? 9 : 5,
  progress: index === 0 ? 1 : index === 1 ? 0.7 : 1,
  ruleSummary: index === 0 ? '每日 · 09:00–09:30' : '',
  remindLevel: task.remindLevel === 'STRONG' ? '强提醒' : task.remindLevel === 'WEAK' ? '弱提醒' : '不提醒',
}))

/** 用任务配置刷新面板行；保留当天已累计的值与完成状态 */
function mockRowOf(task: TaskDto, previous?: PanelTaskRowDto): PanelTaskRowDto {
  const first = task.schedule.windows[0] ?? { startMinute: 0, endMinute: 1439 }
  const value = previous?.value ?? 0
  return {
    taskId: task.id,
    title: task.title,
    enabled: task.enabled,
    completed: previous?.completed ?? false,
    value,
    threshold: task.threshold,
    weight: task.weight,
    unit: BUCKET_UNITS[task.bucket] ?? '',
    windowStartMinute: first.startMinute,
    windowEndMinute: first.endMinute,
    currentStreak: previous?.currentStreak ?? 0,
    bestStreak: previous?.bestStreak ?? 0,
    progress: task.threshold > 0 ? Math.min(1, value / task.threshold) : 0,
    ruleSummary: previous?.ruleSummary ?? '',
    remindLevel:
      task.remindLevel === 'STRONG' ? '强提醒' : task.remindLevel === 'WEAK' ? '弱提醒' : '不提醒',
  }
}

const mockOverview: PanelOverviewDto = {
  date: mockToday(),
  available: true,
  weightedScore: 5.5,
  totalWeight: 8,
  completedCount: 3,
  activeCount: 4,
  bestCurrentStreak: 12,
  weekScores: ['一', '二', '三', '四', '五', '六', '日'].map((label, index) => ({
    date: `mock-${index}`,
    label,
    value: [3, 5, 2.5, 6, 4, 7, 5.5][index],
  })),
  brokenSources: [
    {
      displayName: '屏幕使用',
      message: '未授予使用情况访问权限，数据会一直是 0',
      state: 'NO_PERMISSION',
      actionKey: 'screen_time',
    },
  ],
  rows: mockTaskRows,
  metrics: {
    mock_metric: {
      state: 'VALUE',
      title: '手动打卡 · 完成情况',
      valueText: '完成',
      unit: '',
      date: mockToday(),
      fallback: false,
    },
  },
}

const mockMetricSources: MetricSourceDto[] = [
  {
    sourceKey: 'BUILTIN_MANUAL',
    instanceId: '',
    displayName: '手动打卡',
    groupName: '原生',
    metrics: [
      {
        sourceKey: 'BUILTIN_MANUAL',
        metricKey: null,
        label: '完成情况',
        unit: '',
        instanceId: '',
        instanceLabel: '',
      },
    ],
  },
  {
    sourceKey: 'BUILTIN_SCREEN_TIME',
    instanceId: '',
    displayName: '屏幕使用',
    groupName: '原生',
    metrics: [
      {
        sourceKey: 'BUILTIN_SCREEN_TIME',
        metricKey: null,
        label: '时长',
        unit: '分钟',
        instanceId: '',
        instanceLabel: '',
      },
    ],
  },
  {
    sourceKey: 'PLUGIN_mihealth:steps',
    instanceId: '',
    displayName: '小米健康',
    groupName: '小米健康',
    metrics: [
      {
        sourceKey: 'PLUGIN_mihealth:steps',
        metricKey: 'steps',
        label: '步数',
        unit: '步',
        instanceId: '',
        instanceLabel: '',
      },
      {
        sourceKey: 'PLUGIN_mihealth:sleep',
        metricKey: 'sleep',
        label: '睡眠',
        unit: '分钟',
        instanceId: '',
        instanceLabel: '',
      },
    ],
  },
]

/** 图表配置的浏览器侧精简模型；键名与 Kotlin `ChartConfigCodec` 一致 */
interface MockChartConfig {
  v?: number
  type: string
  timeWindow?: number
  showLegend?: boolean
  title?: string
  density?: string
  series?: {
    source: string
    metric: string
    label: string
    unit: string
    axis?: string
    taskId?: number
  }[]
  categorySource?: string
  topN?: number
}

function parseChartConfig(raw: string | null | undefined): MockChartConfig | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as MockChartConfig
    if (!parsed || typeof parsed !== 'object' || !parsed.type) return null
    return parsed
  } catch {
    return null
  }
}

/** 与 Kotlin `ChartCardConfig.isRenderable()` 同口径的最低要求 */
function isChartRenderable(config: MockChartConfig): boolean {
  const days = config.timeWindow ?? 30
  if (![7, 30, 90].includes(days)) return false
  const series = config.series ?? []
  const usable = series.every((item) => item.source && item.metric)
  switch (config.type) {
    case 'PIE':
      return Boolean(config.categorySource)
    case 'LINE':
    case 'COLUMN':
    case 'AREA':
    case 'SCATTER':
    case 'RING':
      return series.length > 0 && usable
    case 'HEATMAP':
      return series.length === 1 && usable
    default:
      return false
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 最近 N 天，升序，格式与 Kotlin `Dates.todayString()` 一致 */
function mockDates(days: number): string[] {
  const end = new Date()
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(end.getTime() - (days - 1 - index) * 86400000)
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  })
}

/** 浏览器调试用的图表读数：按卡片配置生成可辨认的曲线 */
function mockChartData(tabId: string): Record<string, ChartCardDataDto> {
  const result: Record<string, ChartCardDataDto> = {}
  const cards = (mockCardsByTab[tabId] ?? []).filter((card) => card.type === 'CHART')
  for (const card of cards) {
    const config = parseChartConfig(card.configJson)
    const fallback = {
      cardId: card.cardId,
      chartType: config?.type ?? 'LINE',
      title: config?.title?.trim() || '自定义图表',
      density: config?.density ?? 'COMFORTABLE',
    }
    if (!config || !isChartRenderable(config)) {
      result[card.cardId] = {
        ...fallback,
        state: 'CONFIG_ERROR',
        configError: true,
        model: null,
        categories: null,
        ringTarget: null,
        message: '图表配置已损坏，请重新配置这张卡',
      }
      continue
    }
    const days = config.timeWindow ?? 30
    const xLabels = mockDates(days)
    if (config.type === 'PIE') {
      result[card.cardId] = {
        ...fallback,
        state: 'OK',
        configError: false,
        model: null,
        categories: [
          { label: '微信', value: 52 },
          { label: '浏览器', value: 31 },
          { label: '飞书', value: 18 },
          { label: '其他', value: 12 },
        ],
        ringTarget: null,
        message: null,
      }
      continue
    }
    const series: ChartSeriesDto[] = (config.series ?? []).map((item, index) => ({
      label: item.label,
      unit: item.unit,
      axis: item.axis ?? 'LEFT',
      points: xLabels.map((date, dayIndex) => ({
        date,
        value: Math.max(
          0,
          Math.round(20 + index * 8 + 14 * Math.sin(dayIndex / 2.6 + index) + dayIndex * 0.6),
        ),
      })),
    }))
    const model: ChartModelDto = {
      xLabels,
      series,
      leftUnit: series.find((item) => item.axis === 'LEFT')?.unit ?? null,
      rightUnit: series.find((item) => item.axis === 'RIGHT')?.unit ?? null,
      warnings: series.length > 1 ? ['示例数据：部分序列来自浏览器假数据'] : [],
      showLegend: config.showLegend ?? true,
    }
    result[card.cardId] = {
      ...fallback,
      state: 'OK',
      configError: false,
      model,
      categories: null,
      // 环形进度的目标值与 Compose 一样取自任务阈值，这里给一个示例值
      ringTarget: config.type === 'RING' ? 30 : null,
      message: null,
    }
  }
  return result
}

/** 浏览器调试用的可画序列，结构与 `panel.chart.sources` 对齐 */
const mockChartSources: ChartSourceDto[] = [
  { sourceKey: 'SCREEN_TIME', displayName: '原生', metricKey: 'DURATION_MINUTES', label: '屏幕使用', unit: '分钟', taskId: null },
  { sourceKey: 'MANUAL', displayName: '原生', metricKey: 'FLAG', label: '手动打卡', unit: '', taskId: null },
  { sourceKey: 'CUSTOM_3', displayName: '自定义', metricKey: 'FLAG', label: '背单词', unit: '', taskId: null },
  { sourceKey: 'PLUGIN_mihealth:steps', displayName: '小米健康', metricKey: 'steps', label: '步数', unit: '步', taskId: null },
  { sourceKey: 'PLUGIN_mihealth:sleep', displayName: '小米健康', metricKey: 'sleep', label: '睡眠', unit: '分钟', taskId: null },
  { sourceKey: 'BUILTIN', displayName: '内置', metricKey: 'BUILTIN_DAILY_SCORE', label: '每日得分', unit: '分', taskId: null },
  { sourceKey: 'BUILTIN', displayName: '内置', metricKey: 'BUILTIN_COMPLETION_RATE', label: '每日完成率', unit: '%', taskId: null },
  { sourceKey: 'BUILTIN', displayName: '内置', metricKey: 'BUILTIN_DONE_TASK_COUNT', label: '完成待办数', unit: '条', taskId: null },
  { sourceKey: 'BUILTIN', displayName: '内置', metricKey: 'BUILTIN_MANUAL_MARK_COUNT', label: '手动打卡次数', unit: '次', taskId: null },
  { sourceKey: 'BUILTIN', displayName: '内置', metricKey: 'BUILTIN_STREAK', label: '连击天数走势 · 读书 30 分钟', unit: '天', taskId: 1 },
  { sourceKey: 'BUILTIN', displayName: '内置', metricKey: 'BUILTIN_RULE_COMPLETION', label: '单条规则完成率 · 读书 30 分钟', unit: '%', taskId: 1 },
]

/** 浏览器调试用的插件卡片清单（E 阶段 mock） */
const mockWidgets: PluginWidgetDto[] = [
  {
    pluginId: 'demo',
    pluginName: '示例插件',
    widgetId: 'overview',
    title: '今日概览',
    size: 'SMALL',
    instanceId: '',
    instanceLabel: '',
  },
  {
    pluginId: 'demo',
    pluginName: '示例插件',
    widgetId: 'chat',
    title: '示例对话',
    size: 'LARGE',
    instanceId: '',
    instanceLabel: '',
  },
]

/** 浏览器调试用的插件顶栏卡片 */
const mockHeaderCards: PluginHeaderCardDto[] = [
  {
    pluginId: 'demo',
    pluginName: '示例插件',
    cardId: 'book-count',
    instanceId: '',
    instanceLabel: '',
    title: '藏书数量',
    icon: 'book',
    value: '128',
    caption: '本',
    tone: 'DEFAULT',
    actionId: null,
    actionValue: null,
    launch: null,
    error: null,
  },
  {
    pluginId: 'demo',
    pluginName: '示例插件',
    cardId: 'weather',
    instanceId: '',
    instanceLabel: '',
    title: '今日天气',
    icon: 'weather',
    value: '26°',
    caption: '晴',
    tone: 'PRIMARY',
    actionId: null,
    actionValue: null,
    launch: null,
    error: null,
  },
  {
    pluginId: 'demo',
    pluginName: '示例插件',
    cardId: 'immersive',
    instanceId: '',
    instanceLabel: '',
    title: '沉浸式',
    icon: 'plugin',
    value: '进入',
    caption: '',
    tone: 'DEFAULT',
    actionId: null,
    actionValue: null,
    launch: 'surface',
    error: null,
  },
]

/**
 * 浏览器调试用的插件网页（M7）。
 *
 * 自绘 SVG + 两个动作：`plugin.action` 验证交互回传，`http.fetch` 验证宿主代理。
 * 真实宿主里这份 HTML 来自插件包的 `web/index.html`，这里只是让没有壳时也能点。
 */
const MOCK_PLUGIN_WEB_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; padding: 14px; font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
    background: transparent; color: #1f2430;
  }
  @media (prefers-color-scheme: dark) { body { color: #e7eaf3; } }
  .card { border: 1px solid rgba(127, 137, 163, 0.28); border-radius: 14px; padding: 14px; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .title { font-size: 15px; font-weight: 600; }
  .hint { font-size: 12px; opacity: 0.7; margin-top: 6px; line-height: 1.5; }
  button {
    border: 0; border-radius: 10px; padding: 8px 14px; font-size: 13px; cursor: pointer;
    background: #4f7cff; color: #fff;
  }
  button:active { transform: translateY(1px); }
  .data { margin-top: 10px; font-size: 13px; font-family: ui-monospace, Consolas, monospace; }
  svg { display: block; width: 100%; height: auto; margin-bottom: 10px; }
</style>
</head>
<body>
  <div class="card">
    <svg viewBox="0 0 260 96" role="img" aria-label="示例图形">
      <defs>
        <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#4f7cff" />
          <stop offset="1" stop-color="#8f5bff" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="258" height="94" rx="12" fill="url(#g)" opacity="0.14" />
      <circle cx="46" cy="48" r="24" fill="url(#g)" />
      <path d="M34 50 l9 9 l18 -20" stroke="#fff" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round" />
      <text x="86" y="42" font-size="15" font-weight="600" fill="currentColor">网页插件已运行</text>
      <text x="86" y="63" font-size="12" fill="currentColor" opacity="0.7">sandbox="allow-scripts"</text>
    </svg>
    <div class="row">
      <span class="title">自绘 SVG 卡片</span>
      <button id="refresh">刷新</button>
    </div>
    <div class="hint" id="line">点击「刷新」经宿主调用 plugin.action</div>
    <div class="data" id="data">尚未取数</div>
  </div>
  <script>
    var count = 0;
    document.getElementById('refresh').addEventListener('click', function () {
      window.lifeboard.call('plugin.action', { actionId: 'refresh' }).then(function () {
        count += 1;
        document.getElementById('line').textContent = '宿主已执行动作 ×' + count;
      }).catch(function (error) {
        document.getElementById('line').textContent = '动作失败：' + error.message;
      });
      window.lifeboard.call('http.fetch', { url: 'https://example.com/demo.json' }).then(function (res) {
        var data = JSON.parse(res.body);
        document.getElementById('data').textContent = data.message + '（' + data.value + '）';
      }).catch(function (error) {
        document.getElementById('data').textContent = '取数失败：' + error.message;
      });
    });
    // 浏览器调试页开场自检一次：跨域 iframe 无法被自动化点击，
    // 自动触发一次才能看到「postMessage → 宿主白名单 → 桥 → 回写」整条链路
    setTimeout(function () { document.getElementById('refresh').click(); }, 600);
  </script>
</body>
</html>`

/** mock 的取数次数，让每次刷新能看到变化 */
let mockFetchCount = 0

/** 动作次数只用于让 mock 的「刷新后内容变化」看得见 */
let mockWidgetActionCount = 0

/** 按 widget 现拼一棵树，模拟宿主每次向插件重新要 detailUi */
function mockWidgetTree(pluginId: string, widgetId: string): PluginNodeDto | null {
  if (pluginId !== 'demo') return null
  if (widgetId === 'chat') {
    return {
      type: 'column',
      card: true,
      title: '示例对话',
      spacing: 'NORMAL',
      children: [
        {
          type: 'picker',
          actionId: 'pickSession',
          title: '选择会话',
          mode: 'INLINE',
          selectedIds: ['s1'],
          candidates: [
            { id: 's1', label: '工作台', detail: '活跃', tone: 'OK', disabled: false },
            { id: 's2', label: '随笔', detail: '无新消息', tone: 'NEUTRAL', disabled: false },
          ],
        },
        {
          type: 'chat',
          selfName: '我',
          peerName: '助手',
          showTime: true,
          detailPresentation: 'INLINE',
          maxHeightDp: 220,
          messages: [
            {
              role: 'USER',
              text: '今天天气怎么样？',
              id: 'm1',
              turnId: 't1',
              timeLabel: '10:02',
              pending: false,
              detail: '',
            },
            {
              role: 'ASSISTANT',
              text: '晴，22℃。',
              id: 'm2',
              turnId: 't1',
              timeLabel: '10:02',
              pending: false,
              detail: 'tool: weather.get({city:"北京"})',
            },
            { role: 'SYSTEM', text: '已连接', id: 'm3', turnId: '', timeLabel: null, pending: false, detail: '' },
            {
              role: 'ASSISTANT',
              text: '正在生成…',
              id: 'm4',
              turnId: 't2',
              timeLabel: null,
              pending: true,
              detail: '',
            },
          ],
        },
        {
          type: 'input',
          submitTo: 'main',
          placeholder: '输入消息',
          submitLabel: '发送',
          multiline: false,
          enabled: true,
        },
        {
          type: 'question',
          actionId: 'answer',
          callId: 'call_1',
          title: '需要你确认',
          submitLabel: '提交',
          questions: [
            {
              id: 'q1',
              question: '是否继续执行？',
              detail: '这会修改 3 个文件',
              header: '确认',
              multiSelect: false,
              allowCustom: false,
              options: [
                { label: '继续', description: '立即执行' },
                { label: '取消', description: '不做任何修改' },
              ],
            },
          ],
        },
      ],
    }
  }
  if (widgetId !== 'overview') return null
  return {
    type: 'column',
    card: true,
    title: '今日概览',
    spacing: 'NORMAL',
    children: [
      {
        type: 'status',
        label: '同步状态',
        value: mockWidgetActionCount === 0 ? '5 分钟前' : `刚刚同步（第 ${mockWidgetActionCount} 次）`,
        tone: 'OK',
      },
      { type: 'progress', fraction: 0.6, label: '本周目标', valueText: '3 / 5', tone: 'NEUTRAL' },
      { type: 'divider' },
      {
        type: 'keyValue',
        entries: [
          { key: '数据源', value: '示例插件', tone: 'NEUTRAL' },
          { key: '更新频率', value: '每 15 分钟', tone: 'NEUTRAL' },
        ],
      },
      {
        type: 'row',
        wrap: true,
        children: [
          { type: 'button', label: '立即同步', actionId: 'sync', primary: true },
          {
            type: 'select',
            actionId: 'range',
            label: '时间范围',
            options: [
              { value: '7', label: '近 7 天', payload: null },
              { value: '30', label: '近 30 天', payload: null },
            ],
            selectedValues: ['7'],
          },
        ],
      },
    ],
  }
}

/** 从插件卡配置里取「插件/widget」身份；解析失败返回空串 */
function pluginWidgetKey(raw: string | null | undefined): string {
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as { pluginId?: unknown; widgetId?: unknown }
    if (typeof parsed.pluginId !== 'string' || typeof parsed.widgetId !== 'string') return ''
    return `${parsed.pluginId}/${parsed.widgetId}`
  } catch {
    return ''
  }
}

/**
 * 浏览器里单独调试时的兜底桥。
 *
 * M0 阶段两端壳都还没接上，没有它连空壳都打不开（`window.lifeboard` 不存在）。
 * 返回结构与 Kotlin DTO 对齐的最小假数据，只用于验证页面骨架与主题。
 */
/**
 * 浏览器调试用的插件盘面（M5c-1）。
 *
 * 写操作只改这份内存数据，刷新页面回到初始值；真实数据始终来自 Kotlin 侧。
 */
const mockPluginRows: PluginRowDto[] = [
  {
    pluginId: 'mihealth',
    displayName: '小米健康',
    packageName: 'com.mi.health',
    versionName: '1.4.0',
    archiveName: 'mihealth.jsplugin',
    metricCount: 4,
    trusted: true,
    healthy: true,
    healthMessage: '',
    signatureHashes: ['a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00'],
    needsLogin: true,
    loginText: '已登录：138****1234',
    needsLoginAction: false,
    authStateUnknown: false,
  },
  {
    pluginId: 'dsh',
    displayName: '大石河',
    packageName: 'com.dsh.app',
    versionName: '2.1.3',
    archiveName: 'dsh.jsplugin',
    metricCount: 2,
    trusted: true,
    healthy: null,
    healthMessage: '',
    signatureHashes: ['c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff0011'],
    needsLogin: false,
    loginText: '',
    needsLoginAction: false,
    authStateUnknown: false,
  },
]

let mockPendingPlugins: PendingPluginDto[] = [
  {
    archiveName: 'demo.jsplugin',
    packageName: 'com.demo.plugin',
    versionName: '1.0.0',
    unsigned: false,
    reason: '等待确认签名',
    signatureHashes: ['e5f6a7b8c9d0e1f203142536475869708192a3b4c5d6e7f8091a2b3c4d5e6f70'],
  },
]

const mockBrokenPlugins: PendingPluginDto[] = []

/** 安装出的新包序号，避免 mock 里包名重复 */
let mockInstallSeq = 0

const mockLoginFields = [
  { name: 'account', displayName: '账号', secret: false, hint: '' },
  { name: 'password', displayName: '密码', secret: true, hint: '仅本地保存' },
]

function mockLoginUi(pluginId: string, state: string, extra: Partial<LoginUiDto> = {}): LoginUiDto {  const displayName = mockPluginRows.find((row) => row.pluginId === pluginId)?.displayName ?? pluginId
  return {
    pluginId,
    instanceId: '',
    accountName: null,
    displayName,
    state,
    prompt: '',
    fields: [],
    captchaImage: null,
    error: null,
    canRestart: false,
    message: null,
    ...extra,
  }
}

/** 详情页「插件自定义」块的 mock 节点树（与 widget 卡片同一套渲染器） */
function mockPluginRoot(): PluginNodeDto {
  // 与真实插件一致：数组根由宿主包成不套卡片的 column，各顶层节点由宿主分节
  return {
    type: 'column',
    card: false,
    spacing: 'NORMAL',
    children: [
      { type: 'status', label: '连接状态', value: '正常', tone: 'OK' },
      { type: 'progress', fraction: 0.68, label: '本周目标', valueText: '6800 / 10000', tone: 'NEUTRAL' },
      { type: 'divider' },
      {
        type: 'keyValue',
        entries: [
          { key: '同步频率', value: '每 15 分钟', tone: 'NEUTRAL' },
          { key: '最近同步', value: '刚刚', tone: 'NEUTRAL' },
        ],
      },
    ],
  }
}

const mockRawGroups = [
  {
    metricKey: 'steps',
    displayName: '步数',
    unit: '步',
    records: [
      { timestamp: 1_764_201_600_000, value: 8420, detail: '自动采集' },
      { timestamp: 1_764_188_400_000, value: 7130, detail: '自动采集' },
      { timestamp: 1_764_175_200_000, value: 9980, detail: '自动采集' },
      { timestamp: 1_764_162_000_000, value: 6210, detail: '自动采集' },
    ],
  },
  {
    metricKey: 'sleep',
    displayName: '睡眠',
    unit: '小时',
    records: [
      { timestamp: 1_764_201_600_000, value: 7.5, detail: '昨晚' },
      { timestamp: 1_764_188_400_000, value: 6.8, detail: '前晚' },
    ],
  },
]

/** 设置页子页的浏览器假状态（M5d）：会话内可变 */
const mockCollection = { interval: 'DAILY', supportsAutoRefresh: true }
const mockCapture = { available: true, pauseOnScreenOff: true }
const mockRefreshOptions = [
  { name: 'OFF', label: '关闭' },
  { name: 'MIN_30', label: '每 30 分钟' },
  { name: 'HOUR_1', label: '每小时' },
  { name: 'HOUR_6', label: '每 6 小时' },
  { name: 'HOUR_12', label: '每 12 小时' },
  { name: 'DAILY', label: '每天（约 00:05）' },
]

const mockLogLevels = ['DEBUG', 'INFO', 'INFO', 'WARN', 'ERROR']
const mockLogMessages = [
  '启动完成',
  '插件加载成功：mihealth',
  '同步完成，写入 3 项',
  '屏幕使用权限未授予',
  '网络请求失败：连接超时',
  '页签布局已保存',
  '健康数据写入成功',
  '提醒已发送',
]
/** 浏览器调试用的运行日志；清空后为空，刷新页面恢复 */
let mockLogs = Array.from({ length: 60 }, (_, index) => ({
  id: 60 - index,
  level: mockLogLevels[index % mockLogLevels.length],
  tag: index % 3 === 0 ? 'Sync' : index % 3 === 1 ? 'PluginLoader' : 'Dashboard',
  location: `Mock.kt:${120 + index}`,
  message: mockLogMessages[index % mockLogMessages.length],
  time: Date.now() - index * 60_000,
}))

/**
 * 浏览器调试用的代理状态（M7b）。
 *
 * 端口不是真的在监听：这里只让设置页能点、能看字段；真实端口只存在于壳进程。
 */
const mockProxyStatus = {
  available: true,
  enabled: true,
  running: true,
  host: '127.0.0.1',
  port: 8787,
  actualPort: 8787,
  baseUrl: 'http://127.0.0.1:8787' as string | null,
  remote: false,
  remoteConfirmed: false,
  requiresConfirmation: false,
  ipAllowlist: [] as string[],
  message: null as string | null,
}

const mockProxyAudits = [
  {
    time: Date.now() - 60_000,
    pluginId: 'demo',
    method: 'GET',
    url: 'https://example.com/demo.json',
    status: 200,
    ok: true,
    error: null as string | null,
  },
  {
    time: Date.now() - 180_000,
    pluginId: 'demo',
    method: 'GET',
    url: 'https://evil.example.org/track',
    status: 403,
    ok: false,
    error: '域名不在白名单：evil.example.org',
  },
  {
    time: Date.now() - 240_000,
    pluginId: 'other',
    method: 'POST',
    url: 'https://example.com/upload',
    status: 401,
    ok: false,
    error: 'token 无效',
  },
]

/** 插件 → 覆盖白名单；未设置 key 表示沿用 manifest */
const mockProxyAllowlists: Record<string, string[]> = {}

function mockProxyAllowlistOf(pluginId: string): PluginProxyAllowlistDto {
  // 浏览器 mock 的示例插件 id 是 com.demo.plugin，详情页直接打开时也能看到声明
  const manifest = pluginId === 'demo' || pluginId === 'com.demo.plugin' ? ['example.com'] : []
  const override = mockProxyAllowlists[pluginId]
  return {
    pluginId,
    manifest,
    override: override ?? null,
    effective: override ?? manifest,
    overridden: override !== undefined,
  }
}

function mockProxyStatusCopy() {
  return {
    ...mockProxyStatus,
    ipAllowlist: [...mockProxyStatus.ipAllowlist],
  }
}

/**
 * 规则页的浏览器调试数据（S3）。
 *
 * 只用于没有宿主时点得动：启停、删除、清空今日都改这份内存数组，
 * 刷新页面回到初始值。真实数据始终来自 `rules.page`。
 */
const mockRuleSources: RuleSourceOptionDto[] = [
  { key: 'MANUAL', displayName: '手动打卡', bucket: 'FLAG', unit: '次', isCustom: false, isPlugin: false },
  { key: 'SCREEN_TIME', displayName: '屏幕时长', bucket: 'DURATION_MINUTES', unit: '分钟', isCustom: false, isPlugin: false },
  { key: 'CUSTOM_1', displayName: '喝水', bucket: 'COUNT', unit: '杯', isCustom: true, isPlugin: false },
]

const mockRules: RuleRowDto[] = [
  {
    id: 1,
    sourceKey: 'SCREEN_TIME',
    sourceName: '屏幕时长',
    bucket: 'DURATION_MINUTES',
    conditionSummary: '该应用的任何内容都计',
    scheduleSummary: '每日 · 全天',
    todayCount: 37,
    enabled: true,
  },
  {
    id: 2,
    sourceKey: 'CUSTOM_1',
    sourceName: '喝水',
    bucket: 'COUNT',
    conditionSummary: '含 喝水、水 · 排除 咖啡',
    scheduleSummary: '自定义星期 · 09:00–18:00',
    todayCount: 3,
    enabled: false,
  },
]

const mockRuleApps: RuleAppDto[] = [
  { key: 'com.demo.chat', label: '示例聊天', detail: 'com.demo.chat' },
  { key: 'C:\\Program Files\\Demo\\Demo.exe', label: '示例程序', detail: 'C:\\Program Files\\Demo\\Demo.exe' },
]

/** 原始流水假数据（1.2）：浏览器调试下固定两条，清空后为空 */
let mockNoticeRaws = [
  {
    packageName: 'com.demo.chat',
    title: '打卡成功',
    text: '今日已完成学习打卡',
    matchedSources: '手动打卡',
    postedAt: Date.now() - 60_000,
  },
  {
    packageName: 'com.demo.chat',
    title: '提醒',
    text: '喝水时间到',
    matchedSources: '',
    postedAt: Date.now() - 120_000,
  },
]

function mockRulesPage() {
  return {
    listenerEnabled: false,
    captureEnabled: false,
    ruleCount: mockRules.length,
    enabledCount: mockRules.filter((rule) => rule.enabled).length,
    sources: mockRuleSources,
    groups: [
      {
        packageName: 'com.demo.chat',
        appLabel: '示例聊天',
        todayTotal: mockRules.reduce((sum, rule) => sum + (rule.todayCount ?? 0), 0),
        rules: mockRules,
      },
    ],
  }
}

function mockRuleEdit(ruleId: number): RuleEditDto {
  const rule = mockRules.find((item) => item.id === ruleId)
  return {
    id: rule?.id ?? 0,
    packageName: 'com.demo.chat',
    appLabel: '示例聊天',
    sourceKey: rule?.sourceKey ?? '',
    bucket: rule?.bucket ?? 'FLAG',
    includeKeywords: '',
    excludeKeywords: '',
    timeRegex: '',
    windows: [{ startMinute: 0, endMinute: 23 * 60 + 59 }],
    startDate: '',
    endDate: '',
    repeatType: 'DAILY',
    weekdays: [],
    anchorDay: 1,
    anchorMonth: 1,
    dailyOnce: true,
    enabled: rule?.enabled ?? true,
    sources: mockRuleSources,
    apps: mockRuleApps,
    warning: null,
  }
}

/** 浏览器调试用的趋势假数据：区间不同，天数与数字都不同 */
function mockTrendPage(range: string): TrendPageDto {
  const month = range === 'MONTH'
  const days = month ? 30 : 7
  const today = new Date()
  const daily = Array.from({ length: days }, (_, index) => {
    const date = new Date(today)
    date.setDate(today.getDate() - (days - 1 - index))
    return {
      date: date.toISOString().slice(0, 10),
      score: Math.round((28 + ((index * 7) % 18)) * (month ? 0.85 : 1)),
      completion: Math.min(1, 0.55 + ((index * 3) % 5) * 0.1),
    }
  })
  const totalScore = daily.reduce((sum, day) => sum + day.score, 0)
  const weekDaily = daily.slice(-7).map((day) => ({
    date: day.date,
    minutes: 70 + (day.score % 40),
  }))
  return {
    range: month ? 'MONTH' : 'WEEK',
    summary: {
      totalScore,
      averageScore: totalScore / days,
      averageCompletion: daily.reduce((sum, day) => sum + day.completion, 0) / days,
      perfectDays: daily.filter((day) => day.completion >= 0.999).length,
    },
    daily,
    tasks: [
      {
        id: 1,
        title: '早起打卡',
        enabled: true,
        completedDays: month ? 22 : 6,
        totalDays: days,
        rate: (month ? 22 : 6) / days,
        currentStreak: 5,
        bestStreak: 12,
      },
      {
        id: 2,
        title: '专注 2 小时',
        enabled: true,
        completedDays: month ? 15 : 4,
        totalDays: days,
        rate: (month ? 15 : 4) / days,
        currentStreak: 2,
        bestStreak: 8,
      },
      {
        id: 3,
        title: '阅读 30 分钟',
        enabled: false,
        completedDays: month ? 9 : 2,
        totalDays: days,
        rate: (month ? 9 : 2) / days,
        currentStreak: 0,
        bestStreak: 6,
      },
    ],
    screenTime: {
      hasPermission: true,
      todayMinutes: 96,
      weekMinutes: 640,
      weekDaily,
      appUsage: [
        { packageName: 'code', label: '编辑器', minutes: 82 },
        { packageName: 'browser', label: '浏览器', minutes: 14 },
      ],
    },
  }
}

const mockBridge: NativeBridge = {
  async call(method: string, params?: unknown): Promise<unknown> {    switch (method) {
      case 'app.info':        return {
          packageId: 'com.lifeboard.web',
          versionName: '0.1.0-dev',
          appLabel: 'LifeBoard',
          buildNumber: 1,
          osDescription: 'Browser',
          deviceDescription: 'Dev',
          minPlatform: 'Windows 10',
          targetPlatform: 'Windows 11',
          updatedAt: '',
        }
      case 'app.tasks':
        // 浏览器调试没有真实后台任务：给空列表，指示环保持静止
        return { tasks: [] }
      case 'app.task.cancel':
        return { ok: false }
      case 'rules.page':
        return mockRulesPage()
      case 'workflow.page':
        // 浏览器调试没有宿主库：给空清单，页面显示空态
        return { jobs: [], runs: [], plugins: [] }
      case 'workflow.get':
        return null
      case 'workflow.save':
        return { ok: false, jobId: 0, message: '浏览器调试模式不支持保存任务' }
      case 'workflow.delete':
      case 'workflow.enabled':
        return false
      case 'workflow.run':
        return { ok: false, message: '浏览器调试模式不支持运行任务' }
      case 'trend.page': {
        const range = (params as { range?: string } | undefined)?.range ?? 'WEEK'
        return mockTrendPage(range)
      }
      case 'metrics.page':
        return {
          today: new Date().toISOString().slice(0, 10),
          summary: '原生 2 · 自定义 2 · 插件 3',
          groups: [
            {
              name: '原生',
              items: [
                {
                  sourceKey: 'MANUAL',
                  metricKey: null,
                  displayName: '手动打卡',
                  metricLabel: '完成情况',
                  unit: '',
                  valueText: '暂无数据',
                  hasData: false,
                },
                {
                  sourceKey: 'SCREEN_TIME',
                  metricKey: null,
                  displayName: '屏幕使用',
                  metricLabel: '时长',
                  unit: '分钟',
                  valueText: '96 分钟',
                  hasData: true,
                },
              ],
            },
            {
              name: '自定义',
              items: [
                {
                  sourceKey: 'CUSTOM_1',
                  metricKey: null,
                  displayName: '每日背单词',
                  metricLabel: '次数',
                  unit: '',
                  valueText: '24',
                  hasData: true,
                },
                {
                  sourceKey: 'CUSTOM_2',
                  metricKey: null,
                  displayName: '喝水',
                  metricLabel: '次数',
                  unit: '',
                  valueText: '暂无数据',
                  hasData: false,
                },
              ],
            },
            {
              name: '插件示例',
              items: [
                {
                  sourceKey: 'PLUGIN_DEMO',
                  metricKey: 'steps',
                  displayName: '示例插件',
                  metricLabel: '步数',
                  unit: '步',
                  valueText: '6820 步',
                  hasData: true,
                },
              ],
            },
          ],
        }
      case 'metrics.create':
        return (params as { name?: string } | undefined)?.name?.trim()
          ? true
          : false
      case 'remind.status':
        return {
          permissions: [
            {
              key: 'notification',
              title: '通知权限',
              description: '用于发送提醒通知',
              granted: true,
              required: true,
            },
            {
              key: 'exact_alarm',
              title: '精确闹钟',
              description: '按设定时间准时触发',
              granted: false,
              required: false,
            },
          ],
          tasks: [{ id: 1, title: '测试·弱提醒', level: '弱提醒', threshold: 999 }],
        }
      case 'remind.test':
        return { ok: true, message: '模拟环境：已执行提醒测试' }
      case 'rules.apps':
        return mockRuleApps
      case 'rules.toggle': {
        const { id, enabled } = params as { id: number; enabled: boolean }
        const rule = mockRules.find((item) => item.id === id)
        if (!rule) return false
        rule.enabled = enabled
        return true
      }
      case 'rules.delete': {
        const { id } = params as { id: number }
        const index = mockRules.findIndex((item) => item.id === id)
        if (index < 0) return false
        mockRules.splice(index, 1)
        return true
      }
      case 'rules.clearToday':
        mockRules.forEach((rule) => {
          rule.todayCount = 0
        })
        return true
      case 'rules.permissions.refresh':
        return { listenerEnabled: false, captureEnabled: false, channelReady: false }
      case 'rules.edit': {
        const { ruleId } = params as { ruleId: number }
        return mockRuleEdit(ruleId)
      }
      case 'rules.save': {
        const { rule } = params as { rule: { id: number } }
        return { ok: true, ruleId: rule.id || Date.now(), message: '规则已保存' }
      }
      case 'rules.source.create': {
        const { name, bucket } = params as { name: string; bucket?: string }
        if (!name.trim()) return { ok: false, message: '数据源名称不能为空' }
        mockRuleSources.push({
          key: `CUSTOM_${mockRuleSources.length}`,
          displayName: name.trim(),
          bucket: bucket ?? 'COUNT',
          unit: '',
          isCustom: true,
          isPlugin: false,
        })
        return { ok: true, message: `已新建数据源「${name.trim()}」` }
      }
      case 'notice.debug.page':
        return {
          listenerEnabled: false,
          accessibilityEnabled: false,
          raws: mockNoticeRaws,
        }
      case 'notice.raw.clear':
        mockNoticeRaws = []
        return true
      case 'notice.match.test': {
        const { packageName, content } = params as { packageName: string; content: string }
        if (!packageName) {
          return { packageName, content, matchedSources: [], message: '先选择要测试的应用' }
        }
        // 模拟环境：有内容就算命中手动打卡，便于验证交互；真实判定由宿主完成
        const hits = content.trim() ? ['手动打卡'] : []
        return {
          packageName,
          content,
          matchedSources: hits,
          message: hits.length
            ? `命中 ${hits.length} 条规则`
            : '没有命中：检查关键词、否定词或时段是否拦住了',
        }
      }
      case 'app.ipc.debug':
        return { available: false, lines: [] }
      case 'system.usage': {
        // 浏览器只能读到 Chromium 的 JS 堆，作为降级展示
        const memory = (performance as Performance & {
          memory?: { usedJSHeapSize: number }
        }).memory
        const mb = memory ? memory.usedJSHeapSize / 1048576 : 0
        return {
          platform: 'web',
          totalMb: Math.round(mb),
          appMb: Math.round(mb),
          renderMb: 0,
          gpuMb: 0,
          cpuPercent: null,
          heapUsedMb: Math.round(mb),
          heapMaxMb: null,
          threads: null,
          uptimeSec: Math.round(performance.now() / 1000),
          sampledAt: Date.now(),
          processes: [],
        }
      }
      case 'system.trim':
        return {
          supported: false,
          beforeMb: 0,
          afterMb: 0,
          freedMb: 0,
          actions: [],
          note: '浏览器调试模式不支持清理',
        }
      case 'settings.get': {
        const key = (params as { key?: string } | undefined)?.key
        if (!key) return null
        if (key === 'theme_mode') return 'SYSTEM'
        // 浏览器调试没有宿主数据库：落到 localStorage，
        // 这样页签图标、面板布局等设置刷新后仍在
        try {
          return localStorage.getItem(`lifeboard.mock.settings.${key}`)
        } catch {
          return null
        }
      }
      case 'settings.set': {
        const { key, value } = params as { key?: string; value?: string }
        if (key && typeof value === 'string') {
          try {
            localStorage.setItem(`lifeboard.mock.settings.${key}`, value)
          } catch {
            // 隐私模式等写不进去时忽略，调试页仍可继续用
          }
        }
        return undefined
      }
      case 'network.diagnose': {
        const kind = (params as { kind?: string } | undefined)?.kind === 'dns' ? 'dns' : 'http'
        return { ok: false, kind, durationMs: 0, errorKind: 'unavailable' }
      }
      case 'panel.list': {
        const result: PanelListDto = { tabs: mockTabs, cardsByTab: mockCardsByTab }
        return result
      }
      case 'panel.overview': {
        // 新加的指标卡没有预置读数，这里补一条「暂无数据」，
        // 避免卡片永远停在「正在读取…」（真实宿主由后端按卡计算）
        const metrics = { ...mockOverview.metrics }
        for (const card of mockCardsByTab.builtin_panel ?? []) {
          if (card.type !== 'METRIC' || metrics[card.cardId]) continue
          const option = mockMetricSources
            .flatMap((source) => source.metrics)
            .find(
              (item) =>
                item.sourceKey === card.sourceKey &&
                (item.metricKey ?? null) === (card.metricKey ?? null),
            )
          metrics[card.cardId] = option
            ? {
                state: 'NO_DATA',
                title: option.label,
                valueText: '',
                unit: option.unit,
                date: null,
                fallback: false,
              }
            : {
                state: 'SOURCE_UNAVAILABLE',
                title: '指标',
                valueText: '',
                unit: '',
                date: null,
                fallback: false,
              }
        }
        // 任务的完成/停用/删除会就地改 mockTaskRows，这里按当前状态重算汇总
        const active = mockTaskRows.filter((row) => row.enabled)
        return {
          ...mockOverview,
          rows: mockTaskRows,
          weightedScore: active.filter((row) => row.completed).reduce((sum, row) => sum + row.weight, 0),
          totalWeight: active.reduce((sum, row) => sum + row.weight, 0),
          completedCount: active.filter((row) => row.completed).length,
          activeCount: active.length,
          metrics,
        }
      }
      case 'panel.metric.sources':
        return mockMetricSources
      case 'panel.card.add': {
        const { tabId, type, sourceKey, metricKey, configJson } = params as {
          tabId: string
          type: string
          sourceKey?: string
          metricKey?: string
          configJson?: string
        }
        if (type === 'PLUGIN_WIDGET' && !pluginWidgetKey(configJson)) {
          return { ok: false, message: '插件卡片缺少插件或卡片标识' }
        }
        if (type === 'METRIC' && !sourceKey) {
          return { ok: false, message: '指标卡需要先选择数据源' }
        }
        if (type === 'CHART') {
          if (!configJson) return { ok: false, message: '图表卡需要先完成配置' }
          const config = parseChartConfig(configJson)
          if (!config) return { ok: false, message: '图表配置不完整或已损坏' }
          if (!isChartRenderable(config)) {
            return { ok: false, message: '这张图表的配置还不完整，请检查后再保存' }
          }
        }
        const list = mockCardsByTab[tabId] ?? []
        const repeatable = type === 'METRIC' || type === 'CHART' || type === 'PLUGIN_WIDGET'
        const duplicate = repeatable
          ? type === 'METRIC'
            ? list.some(
                (card) =>
                  card.type === 'METRIC' &&
                  card.sourceKey === sourceKey &&
                  (card.metricKey ?? null) === (metricKey ?? null),
              )
            : type === 'PLUGIN_WIDGET'
              ? list.some(
                  (card) =>
                    card.type === 'PLUGIN_WIDGET' &&
                    pluginWidgetKey(card.configJson) === pluginWidgetKey(configJson),
                )
              : false
          : list.some((card) => card.type === type)
        if (duplicate) return { ok: false, message: '这个页签里已经有同样的卡片了' }
        const order = list.reduce((max, card) => Math.max(max, card.order), -1) + 1
        const card = mockCard(`card_${Date.now()}`, type, order, {
          tabId,
          sourceKey: type === 'METRIC' ? sourceKey ?? null : null,
          metricKey: type === 'METRIC' ? metricKey ?? null : null,
          configJson:
            type === 'CHART' || type === 'PLUGIN_WIDGET' ? configJson ?? null : null,
        })
        mockCardsByTab[tabId] = [...list, card]
        return { ok: true, message: null }
      }
      case 'panel.card.delete': {
        const { tabId, cardId } = params as { tabId: string; cardId: string }
        const list = mockCardsByTab[tabId] ?? []
        if (!list.some((card) => card.cardId === cardId)) return false
        mockCardsByTab[tabId] = list
          .filter((card) => card.cardId !== cardId)
          .map((card, index) => ({ ...card, order: index }))
        return true
      }
      case 'panel.card.enabled': {
        const { cardId, enabled } = params as { cardId: string; enabled: boolean }
        const tabId = Object.keys(mockCardsByTab).find((key) =>
          (mockCardsByTab[key] ?? []).some((card) => card.cardId === cardId),
        )
        if (!tabId) return false
        mockCardsByTab[tabId] = mockCardsByTab[tabId].map((card) =>
          card.cardId === cardId ? { ...card, enabled } : card,
        )
        return true
      }
      case 'panel.card.move': {
        const { tabId, cardId, to } = params as { tabId: string; cardId: string; to: number }
        const list = [...(mockCardsByTab[tabId] ?? [])].sort((a, b) => a.order - b.order)
        const from = list.findIndex((card) => card.cardId === cardId)
        if (from < 0) return false
        const target = Math.min(Math.max(to, 0), list.length - 1)
        if (from === target) return true
        const [moved] = list.splice(from, 1)
        list.splice(target, 0, moved)
        mockCardsByTab[tabId] = list.map((card, index) => ({ ...card, order: index }))
        return true
      }
      case 'panel.card.moveTab': {
        const { cardId, fromTabId, toTabId } = params as {
          cardId: string
          fromTabId: string
          toTabId: string
        }
        if (fromTabId === toTabId) return false
        const source = mockCardsByTab[fromTabId] ?? []
        const card = source.find((item) => item.cardId === cardId)
        if (!card) return false
        const target = mockCardsByTab[toTabId] ?? []
        const duplicate =
          card.type === 'METRIC'
            ? target.some(
                (item) =>
                  item.type === 'METRIC' &&
                  item.sourceKey === card.sourceKey &&
                  (item.metricKey ?? null) === (card.metricKey ?? null),
              )
            : card.type === 'CHART' || card.type === 'PLUGIN_WIDGET'
              ? false
              : target.some((item) => item.type === card.type)
        if (duplicate) return false
        mockCardsByTab[fromTabId] = source
          .filter((item) => item.cardId !== cardId)
          .map((item, index) => ({ ...item, order: index }))
        mockCardsByTab[toTabId] = [
          ...target,
          { ...card, tabId: toTabId, order: target.length },
        ]
        return true
      }
      case 'panel.card.config': {
        const { tabId, cardId, configJson } = params as {
          tabId: string
          cardId: string
          configJson: string
        }
        const list = mockCardsByTab[tabId] ?? []
        const current = list.find((card) => card.cardId === cardId)
        if (!current) return false
        if (current.type === 'CHART') {
          const config = parseChartConfig(configJson)
          if (!config || !isChartRenderable(config)) return false
        }
        mockCardsByTab[tabId] = list.map((card) =>
          card.cardId === cardId ? { ...card, configJson } : card,
        )
        return true
      }
      case 'panel.card.rebind': {
        const { tabId, cardId, sourceKey, metricKey } = params as {
          tabId: string
          cardId: string
          sourceKey: string
          metricKey?: string | null
        }
        if (!sourceKey) return false
        const list = mockCardsByTab[tabId] ?? []
        const current = list.find((card) => card.cardId === cardId)
        if (!current || current.type !== 'METRIC') return false
        const duplicated = list.some(
          (card) =>
            card.cardId !== cardId &&
            card.type === 'METRIC' &&
            card.sourceKey === sourceKey &&
            (card.metricKey ?? null) === (metricKey ?? null),
        )
        if (duplicated) return false
        mockCardsByTab[tabId] = list.map((card) =>
          card.cardId === cardId ? { ...card, sourceKey, metricKey: metricKey ?? null } : card,
        )
        return true
      }
      case 'panel.tab.restore':
        return true
      case 'panel.tab.create': {
        const name = String((params as { name?: unknown } | undefined)?.name ?? '').trim()
        if (!name || name.length > 20) throw new Error('页签名不能为空且不超过 20 个字符')
        const tabId = `user_${Date.now()}`
        const order = mockTabs.reduce((max, tab) => Math.max(max, tab.order), -1) + 1
        mockTabs.push({ tabId, name, order, isBuiltin: false, enabled: true, route: null })
        return { tabId }
      }
      case 'panel.tab.rename': {
        const { tabId, name } = params as { tabId: string; name: string }
        const tab = mockTabs.find((item) => item.tabId === tabId)
        if (!tab || !name.trim() || name.length > 20) return false
        tab.name = name.trim()
        return true
      }
      case 'panel.tab.delete': {
        const { tabId } = params as { tabId: string }
        const index = mockTabs.findIndex((item) => item.tabId === tabId)
        if (index < 0 || mockTabs[index].isBuiltin) return false
        mockTabs.splice(index, 1)
        delete mockCardsByTab[tabId]
        return true
      }
      case 'panel.tab.move': {
        const { tabId, to } = params as { tabId: string; to: number }
        const from = mockTabs.findIndex((item) => item.tabId === tabId)
        if (from < 0) return false
        const target = Math.min(Math.max(to, 0), mockTabs.length - 1)
        if (from === target) return true
        const [moved] = mockTabs.splice(from, 1)
        mockTabs.splice(target, 0, moved)
        mockTabs.forEach((tab, index) => {
          tab.order = index
        })
        return true
      }
      case 'panel.tab.enabled': {
        const { tabId, enabled } = params as { tabId: string; enabled: boolean }
        const tab = mockTabs.find((item) => item.tabId === tabId)
        if (!tab) return false
        tab.enabled = enabled
        return true
      }
      case 'panel.task.get': {
        const { taskId } = params as { taskId: number }
        if (taskId === 0) {
          return {
            id: 0,
            title: '',
            sourceKey: 'SCREEN_TIME',
            bucket: 'DURATION_MINUTES',
            threshold: 30,
            weight: 1,
            remindLevel: 'WEAK',
            doneRemindLevel: 'NONE',
            doneToastEnabled: true,
            windowOffsetMinutes: 5,
            ruleId: 0,
            timeSource: 'FOLLOW_RULE',
            enabled: true,
            schedule: {
              windows: [{ startMinute: 0, endMinute: 23 * 60 + 30 }],
              startDate: '',
              endDate: '',
              repeatType: 'DAILY',
              weekdays: [],
              anchorDay: 1,
              anchorMonth: 1,
            },
          } satisfies TaskDto
        }
        const task = mockTasks.find((item) => item.id === taskId)
        if (!task) throw new Error('任务不存在')
        return task
      }
      case 'panel.task.save': {
        const { task } = params as { task: TaskDto }
        const title = task.title.trim()
        if (!title) throw new Error('任务名称不能为空')
        if (!(task.threshold > 0)) throw new Error('阈值需为大于 0 的数字')
        if (!(task.weight > 0)) throw new Error('权重需为大于 0 的数字')
        const first = task.schedule.windows[0] ?? { startMinute: 0, endMinute: 1439 }
        if (first.startMinute >= first.endMinute) throw new Error('检测时段结束必须晚于开始')
        const id = task.id === 0 ? Math.max(0, ...mockTasks.map((item) => item.id)) + 1 : task.id
        const saved: TaskDto = { ...task, id, title }
        const index = mockTasks.findIndex((item) => item.id === id)
        if (index >= 0) mockTasks[index] = saved
        else mockTasks.push(saved)
        const rowIndex = mockTaskRows.findIndex((row) => row.taskId === id)
        const row = mockRowOf(saved, rowIndex >= 0 ? mockTaskRows[rowIndex] : undefined)
        if (rowIndex >= 0) mockTaskRows[rowIndex] = row
        else mockTaskRows.push(row)
        return { taskId: id }
      }
      case 'panel.task.delete': {
        const { taskId } = params as { taskId: number }
        const index = mockTasks.findIndex((item) => item.id === taskId)
        if (index < 0) return false
        mockTasks.splice(index, 1)
        const rowIndex = mockTaskRows.findIndex((row) => row.taskId === taskId)
        if (rowIndex >= 0) mockTaskRows.splice(rowIndex, 1)
        return true
      }
      case 'panel.task.enabled': {
        const { taskId, enabled } = params as { taskId: number; enabled: boolean }
        const task = mockTasks.find((item) => item.id === taskId)
        if (!task) return false
        task.enabled = enabled
        const row = mockTaskRows.find((item) => item.taskId === taskId)
        if (row) row.enabled = enabled
        return true
      }
      case 'panel.task.markDone': {
        const { taskId } = params as { taskId: number }
        const row = mockTaskRows.find((item) => item.taskId === taskId)
        if (!row) return { ok: false, message: '任务不存在' }
        if (mockHasMetric.has(taskId)) {
          return { ok: false, message: '今天已经采集到数据，不能手动完成' }
        }
        row.completed = true
        row.value = row.threshold
        row.progress = 1
        row.currentStreak += 1
        row.bestStreak = Math.max(row.bestStreak, row.currentStreak)
        return { ok: true, message: null }
      }
      case 'panel.task.reevaluate': {
        return { count: mockTasks.filter((item) => item.enabled).length }
      }
      case 'panel.task.sources':
        return mockTaskSources
      case 'panel.rule.list':
        return mockRuleGroups
      case 'panel.chart.data': {
        const { tabId } = params as { tabId: string }
        return mockChartData(tabId)
      }
      case 'panel.chart.sources':
        return mockChartSources
      case 'panel.widget.list':
        return mockWidgets
      case 'panel.widget.tree': {
        const { pluginId, widgetId } = params as { pluginId: string; widgetId: string }
        return { root: mockWidgetTree(pluginId, widgetId) }
      }
      case 'plugin.header.list': {
        const { pluginIds } = (params ?? {}) as { pluginIds?: string[] }
        if (pluginIds && pluginIds.length > 0 && !pluginIds.includes('demo')) return { cards: [] }
        return { cards: mockHeaderCards }
      }
      case 'plugin.action': {
        const { actionId } = params as { pluginId: string; actionId: string; value?: string }
        mockWidgetActionCount += 1
        return { ok: true, message: `已执行：${actionId}` }
      }
      case 'surface.enter': {
        const { pluginId } = params as { pluginId: string }
        return { accepted: true, pluginId, state: 'ACCEPTED_SURFACE_PENDING' }
      }
      case 'surface.config.get': {
        const { pluginId } = params as { pluginId: string }
        return { pluginId, urls: [], preferFastest: false, maxUrls: 5 }
      }
      case 'surface.config.set': {
        const { pluginId, urls, preferFastest } = params as {
          pluginId: string
          urls: string[]
          preferFastest: boolean
        }
        return { pluginId, urls, preferFastest }
      }
      case 'surface.probe': {
        const { pluginId } = params as { pluginId: string }
        return { candidates: [], pickedUrl: null, note: `${pluginId} 未配置地址` }
      }
      case 'surface.skin.auth.status': {
        const { pluginId } = params as { pluginId: string }
        return { pluginId, granted: false, origin: null, records: [] }
      }
      case 'surface.skin.auth.grant':
        return { granted: true, pluginId: 'demo', origin: '' }
      case 'surface.skin.auth.list': {
        const { pluginId } = params as { pluginId: string }
        return { pluginId, records: [] }
      }
      case 'surface.skin.auth.revoke': {
        const { pluginId } = params as { pluginId: string }
        return { pluginId, revoked: 0, remaining: 0 }
      }
      case 'plugin.dataset.auth.list': {
        const { pluginId } = params as { pluginId: string }
        return { pluginId, provider: [], consumer: [] }
      }
      case 'plugin.dataset.auth.grant': {
        const grant = params as {
          consumerPluginId: string
          providerPluginId: string
          providerInstanceId?: string
          datasetKey: string
          schemaVersion: number
        }
        return {
          consumerPluginId: grant.consumerPluginId,
          providerPluginId: grant.providerPluginId,
          providerInstanceId: grant.providerInstanceId ?? '',
          datasetKey: grant.datasetKey,
          schemaVersion: grant.schemaVersion,
          declarationDigest: '',
        }
      }
      case 'plugin.dataset.auth.revoke':
        return { revoked: 0 }
      case 'plugin.dataset.auth.revokeAll':
        return { asConsumer: 0, asProvider: 0 }
      case 'plugin.dataset.clear':
        return { cleared: 0 }
      case 'plugin.session.submit': {
        const { text } = params as { pluginId: string; key: string; text: string }
        mockWidgetActionCount += 1
        return { ok: true, message: `已发送：${text}` }
      }
      case 'plugin.web.page': {
        const { pluginId, instanceId, purpose } = params as {
          pluginId: string
          instanceId?: string
          purpose?: 'view' | 'surface'
          route?: string
        }
        const base = {
          purpose: purpose ?? 'view',
          instanceId: instanceId ?? '',
          resolutionId: null,
          origin: null,
          skin: null,
        }
        if (pluginId !== 'demo') {
          return {
            available: false,
            entry: null,
            html: null,
            external: null,
            message: '示例插件没有网页入口',
            ...base,
          }
        }
        return {
          available: true,
          entry: 'web/index.html',
          html: MOCK_PLUGIN_WEB_HTML,
          external: null,
          message: null,
          ...base,
        }
      }
      case 'http.fetch': {
        const { url } = params as { pluginId: string; url: string }
        let host = ''
        try {
          host = new URL(url).hostname
        } catch {
          return {
            ok: false,
            status: 0,
            headers: {},
            body: '',
            bodyBase64: null,
            error: `url 不合法：${url}`,
          }
        }
        if (host !== 'example.com' && !host.endsWith('.example.com')) {
          return {
            ok: false,
            status: 0,
            headers: {},
            body: '',
            bodyBase64: null,
            error: `域名不在白名单：${host}`,
          }
        }
        mockFetchCount += 1
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            message: '来自 example.com 的演示数据',
            value: mockFetchCount,
          }),
          bodyBase64: null,
          error: null,
        }
      }
      case 'plugin.proxy.status':
        return mockProxyStatusCopy()
      case 'plugin.proxy.configure': {
        const input = (params ?? {}) as {
          enabled?: boolean
          host?: string
          port?: number
          remoteConfirmed?: boolean
          ipAllowlist?: string[]
        }
        if (input.enabled && input.host === '0.0.0.0' && !input.remoteConfirmed) {
          return {
            ...mockProxyStatusCopy(),
            requiresConfirmation: true,
            message: '绑定 0.0.0.0 允许局域网访问，需要二次确认',
          }
        }
        if (typeof input.enabled === 'boolean') mockProxyStatus.enabled = input.enabled
        if (input.host) mockProxyStatus.host = input.host
        if (typeof input.port === 'number') mockProxyStatus.port = input.port
        if (input.ipAllowlist) mockProxyStatus.ipAllowlist = [...input.ipAllowlist]
        mockProxyStatus.remote = mockProxyStatus.host === '0.0.0.0'
        mockProxyStatus.remoteConfirmed = mockProxyStatus.remote
          ? Boolean(input.remoteConfirmed ?? mockProxyStatus.remoteConfirmed)
          : false
        mockProxyStatus.running = mockProxyStatus.enabled
        mockProxyStatus.actualPort = mockProxyStatus.enabled ? mockProxyStatus.port || 8787 : 0
        mockProxyStatus.baseUrl = mockProxyStatus.enabled
          ? `http://127.0.0.1:${mockProxyStatus.actualPort}`
          : null
        mockProxyStatus.requiresConfirmation = false
        mockProxyStatus.message = null
        return mockProxyStatusCopy()
      }
      case 'plugin.proxy.token': {
        const { pluginId, rotate } = params as { pluginId: string; rotate?: boolean }
        return {
          pluginId,
          token: rotate ? `mock-token-${pluginId}-${Date.now()}` : `mock-token-${pluginId}`,
        }
      }
      case 'plugin.proxy.audit': {
        const { limit } = (params ?? {}) as { limit?: number }
        return mockProxyAudits.slice(0, limit ?? 100)
      }
      case 'plugin.proxy.allowlist': {
        const { pluginId } = params as { pluginId: string }
        return mockProxyAllowlistOf(pluginId)
      }
      case 'plugin.proxy.allowlist.set': {
        const { pluginId, entries, reset } = params as {
          pluginId: string
          entries?: string[]
          reset?: boolean
        }
        if (reset) delete mockProxyAllowlists[pluginId]
        else mockProxyAllowlists[pluginId] = [...(entries ?? [])]
        return mockProxyAllowlistOf(pluginId)
      }
      case 'plugin.list': {
        const result: PluginListDto = { installed: [], pending: [], broken: [], ready: true }
        return result
      }
      case 'plugin.page': {
        const page: PluginPageDto = {
          engineUnavailable: false,
          installed: mockPluginRows.map((row) => ({ ...row })),
          pending: mockPendingPlugins.map((row) => ({ ...row })),
          broken: mockBrokenPlugins.map((row) => ({ ...row })),
        }
        return page
      }
      case 'plugin.install': {
        mockInstallSeq += 1
        const packageName = `com.demo.installed${mockInstallSeq}`
        mockPendingPlugins = [
          ...mockPendingPlugins,
          {
            archiveName: `installed${mockInstallSeq}.jsplugin`,
            packageName,
            versionName: '1.0.0',
            unsigned: false,
            reason: '等待确认签名',
            signatureHashes: ['9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0'],
          },
        ]
        const result: PluginInstallResultDto = {
          kind: 'INSTALLED',
          packageName,
          versionName: '1.0.0',
          existingVersionName: null,
          message: `已导入 ${packageName}，确认指纹后才会启用`,
        }
        return result
      }
      case 'plugin.overwrite': {
        const { confirm } = params as { confirm: boolean }
        return confirm
      }
      case 'plugin.trust': {
        const { archiveName } = params as { archiveName: string }
        const pending = mockPendingPlugins.find((row) => row.archiveName === archiveName)
        if (!pending || pending.unsigned) return false
        mockPendingPlugins = mockPendingPlugins.filter((row) => row.archiveName !== archiveName)
        mockPluginRows.push({
          pluginId: pending.packageName,
          displayName: pending.packageName,
          packageName: pending.packageName,
          versionName: pending.versionName,
          archiveName: pending.archiveName,
          metricCount: 0,
          trusted: true,
          healthy: null,
          healthMessage: '',
          signatureHashes: pending.signatureHashes,
          needsLogin: false,
          loginText: '',
          needsLoginAction: false,
          authStateUnknown: false,
        })
        return true
      }
      case 'plugin.deletePending': {
        const { archiveName } = params as { archiveName: string }
        mockPendingPlugins = mockPendingPlugins.filter((row) => row.archiveName !== archiveName)
        return true
      }
      case 'plugin.enabled': {
        const { pluginId, enabled } = params as { pluginId: string; enabled: boolean }
        const row = mockPluginRows.find((item) => item.pluginId === pluginId)
        if (!row) return false
        row.trusted = enabled
        row.healthMessage = ''
        row.healthy = null
        return true
      }
      case 'plugin.uninstall': {
        const { pluginId } = params as { pluginId: string }
        const index = mockPluginRows.findIndex((row) => row.pluginId === pluginId)
        if (index >= 0) mockPluginRows.splice(index, 1)
        return true
      }
      case 'plugin.clearData': {
        const { pluginId } = params as { pluginId: string }
        const row = mockPluginRows.find((item) => item.pluginId === pluginId)
        if (!row) return false
        row.healthy = null
        row.healthMessage = ''
        row.loginText = row.needsLogin ? '未登录' : ''
        row.needsLoginAction = row.needsLogin
        row.authStateUnknown = false
        return true
      }
      case 'plugin.sync':
        return { ok: true, message: '同步完成，写入 3 项' }
      case 'plugin.auth': {
        const { pluginId, intent, values } = params as {
          pluginId: string
          intent: string
          values?: Record<string, string>
        }
        if (intent === 'LOGOUT') {
          const row = mockPluginRows.find((item) => item.pluginId === pluginId)
          if (row) {
            row.loginText = '未登录'
            row.needsLoginAction = true
          }
          return mockLoginUi(pluginId, 'CLOSED', { message: '已退出登录' })
        }
        if (intent === 'SUBMIT') {
          if (!values?.account) {
            return mockLoginUi(pluginId, 'FAILED', {
              error: '账号不能为空',
              message: '登录失败：账号不能为空',
            })
          }
          const row = mockPluginRows.find((item) => item.pluginId === pluginId)
          const displayName = row?.displayName ?? pluginId
          if (row) {
            row.loginText = `已登录：${values.account}`
            row.needsLoginAction = false
            row.authStateUnknown = false
          }
          return mockLoginUi(pluginId, 'SUCCESS', { message: `${displayName} 登录成功` })
        }
        if (intent === 'ABANDON') {
          return mockLoginUi(pluginId, 'CLOSED', { message: '已退出登录' })
        }
        return mockLoginUi(pluginId, 'NEED_INPUT', {
          prompt: '请登录插件账号',
          fields: mockLoginFields,
        })
      }
      case 'plugin.detail': {
        const { pluginId, instanceId = '' } = params as {
          pluginId: string
          instanceId?: string
        }
        const row = mockPluginRows.find((item) => item.pluginId === pluginId)
        const result: PluginDetailDto = {
          info: row ? { ...row } : null,
          root: row?.trusted ? mockPluginRoot() : null,
          instances: [{ instanceId: '', label: '默认账号' }],
          instanceId,
        }
        return result
      }
      case 'plugin.instance.list':
        return { instances: [{ instanceId: '', label: '默认账号' }] }
      case 'plugin.instance.create':
        return { instanceId: `inst_mock${Date.now().toString(16)}`, label: '账号 2' }
      case 'plugin.instance.rename':
      case 'plugin.instance.delete':
        return true
      case 'plugin.detail.raw': {
        const result: PluginRawDto = {
          groups: mockRawGroups,
          availableFrom: '2026-11-01',
          availableTo: '2026-11-28',
        }
        return result
      }
      case 'plugin.detail.order.get':
        return { mode: 'default', order: [] }
      case 'plugin.detail.order.set':
        return true
      case 'settings.collection':
        return {
          interval: mockCollection.interval,
          supportsAutoRefresh: mockCollection.supportsAutoRefresh,
          options: mockCollection.supportsAutoRefresh ? mockRefreshOptions : [],
        }
      case 'settings.collection.set': {
        const { interval } = params as { interval: string }
        if (!mockRefreshOptions.some((item) => item.name === interval)) return false
        mockCollection.interval = interval
        return true
      }
      case 'settings.capture':
        return { ...mockCapture }
      case 'settings.capture.set': {
        const { pauseOnScreenOff } = params as { pauseOnScreenOff: boolean }
        if (!mockCapture.available) return false
        mockCapture.pauseOnScreenOff = pauseOnScreenOff
        return true
      }
      case 'app.icon':
        // 浏览器里没有宿主图标，前端走首字母占位
        return { dataUri: null }
      case 'app.native.status':
        // 浏览器调试用的模拟自检项（M9）：真实安卓由宿主返回，
        // 桌面端返回 available=false（整块显示「当前平台没有」）
        return {
          available: true,
          items: [
            {
              key: 'exact_alarm',
              title: '精确闹钟',
              description: '缺了会在 Doze 模式下延后触发，可能错过检测时段',
              granted: true,
              required: true,
              detail: null,
            },
            {
              key: 'notification',
              title: '通知权限',
              description: '弱提醒依赖通知；缺了会自动升级为强提醒响铃',
              granted: false,
              required: true,
              detail: null,
            },
            {
              key: 'notice_listener',
              title: '通知使用权（M4）',
              description: '识别飞书打卡与多邻国目标达成，缺了这两个源永远没有数据',
              granted: false,
              required: false,
              detail: null,
            },
            {
              key: 'accessibility',
              title: '读屏采集（无障碍）',
              description: '未授权：屏幕使用与打卡识别都会失效，需在系统无障碍里开启本应用',
              granted: false,
              required: false,
              detail: null,
            },
            {
              key: 'lsposed',
              title: 'LSPosed 模块',
              description: '已捕获到系统通知 hook 上报，模块在 system_server 中正常工作',
              granted: true,
              required: false,
              detail: '最近一次上报：11-28 20:41',
            },
          ],
        }
      case 'app.native.open':
        return true
      case 'panel.sourceHealth.open':
        return true
      case 'log.page': {
        const { level, query, limit, offset } = params as {
          level?: string | null
          query?: string | null
          limit: number
          offset: number
        }
        const text = (query ?? '').trim()
        const filtered = mockLogs.filter(
          (row) =>
            (!level || row.level === level) &&
            (!text || row.message.includes(text) || row.tag.includes(text)),
        )
        const page = filtered.slice(offset, offset + limit)
        return {
          records: page,
          total: mockLogs.length,
          hasMore: offset + page.length < mockLogs.length,
          exportAvailable: true,
        }
      }
      case 'log.export':
        return { ok: true, message: `已导出 ${mockLogs.length} 条日志（浏览器模拟）` }
      case 'log.clear':
        mockLogs = []
        return { ok: true, message: '已清空日志与插件快照' }
      default:
        throw new Error(`未知桥方法：${method}`)
    }
  },
  on() {
    // 浏览器调试时没有宿主事件源；返回空取消函数即可
    return () => undefined
  },
}

type BridgeHandler = (payload: unknown) => void

/** 宿主 → 前端推送的订阅表（M2 只有桌面壳需要，安卓壳由原生侧回调同名入口） */
const eventHandlers = new Map<string, Set<BridgeHandler>>()

interface CefQueryRequest {
  request: string
  persistent?: boolean
  onSuccess?: (response: string) => void
  onFailure?: (errorCode: number, errorMessage: string) => void
}

type CefWindow = Window & { cefQuery?: (request: CefQueryRequest) => void }

function cefQueryOf(target: Window): CefWindow['cefQuery'] {
  return (target as CefWindow).cefQuery
}

function ensureEventChannel() {
  const target = window as CefWindow & {
    __lifeboardEmit?: (event: string, payload: unknown) => void
  }
  if (target.__lifeboardEmit) return
  target.__lifeboardEmit = (event, payload) => {
    eventHandlers.get(event)?.forEach((handler) => handler(payload))
  }
}

/** 订阅一个宿主事件，返回取消订阅函数（两个壳共用） */
function addEventHandler(event: string, handler: BridgeHandler): () => void {
  const handlers = eventHandlers.get(event) ?? new Set<BridgeHandler>()
  handlers.add(handler)
  eventHandlers.set(event, handlers)
  return () => {
    handlers.delete(handler)
  }
}

/**
 * 桌面壳（M2）的桥：把 JCEF 的 `cefQuery` 包成与安卓端一致的 `call/on`。
 *
 * 响应体是 M1 定下的 `{ok:true,result}` / `{ok:false,error}`，
 * 成功取出 `result`，失败拼成可读错误——前端各处只关心「拿到数据」或「抛异常」。
 */
const desktopBridge: NativeBridge = {
  call(method: string, params?: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const cefQuery = cefQueryOf(window)
      if (!cefQuery) {
        reject(new Error('桌面桥未注入：window.cefQuery 不存在'))
        return
      }
      cefQuery({
        request: JSON.stringify({ method, params }),
        persistent: false,
        onSuccess(response) {
          try {
            const parsed = JSON.parse(response) as
              | { ok: true; result: unknown }
              | { ok: false; error: { code: string; message: string } }
            if (parsed.ok) resolve(parsed.result)
            else reject(new Error(`${parsed.error.code}：${parsed.error.message}`))
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        },
        onFailure(errorCode, errorMessage) {
          reject(new Error(`cefQuery 失败（${errorCode}）：${errorMessage}`))
        },
      })
    })
  },

  on(event: string, handler: BridgeHandler) {
    return addEventHandler(event, handler)
  },
}

interface AndroidNative {
  /**
   * 由 `@JavascriptInterface` 注入。
   *
   * `token` 是主页面加载时宿主注入的一次性令牌（见 1.6 访问控制）：
   * 插件 iframe 读不到父页面的令牌，外部页面导航后令牌作废。
   */
  call: (token: string, id: string, method: string, paramsJson: string) => void
}

type AndroidWindow = Window & {
  lifeboardNative?: AndroidNative
  /** 主页面加载时由宿主注入；iframe 与外部页面拿不到 */
  __lifeboardBridgeToken?: string
  /** 安卓壳回推结果的入口 */
  __lifeboardResolve?: (id: string, response: string) => void
}

function androidNativeOf(target: Window): AndroidNative | undefined {
  return (target as AndroidWindow).lifeboardNative
}

/** 在途请求表：id → Promise 的收尾函数与超时定时器 */
const pendingCalls = new Map<
  string,
  {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer?: ReturnType<typeof setTimeout>
  }
>()
let callSeq = 0

/**
 * 安卓桥调用超时。
 *
 * 宿主若因崩溃、页面重载或漏回调没调 `__lifeboardResolve`，在途请求会永久挂起、
 * 调用方的 loading 永不结束，pendingCalls 也只增不减。普通方法 60s 足够；
 * 需要用户在系统界面里操作（选文件、登录、导出另存）的方法耗时不可控，不设超时；
 * 主动采集、插件动作、网络代理可能较慢，放宽到 5 分钟。
 */
const ANDROID_CALL_TIMEOUT_MS = 60_000
const ANDROID_LONG_CALL_TIMEOUT_MS = 5 * 60_000
const ANDROID_NO_TIMEOUT = new Set(['plugin.install', 'plugin.auth', 'log.export'])
const ANDROID_LONG_CALLS = new Set([
  'plugin.sync',
  'plugin.action',
  'plugin.session.submit',
  'http.fetch',
  // 编排任务串行执行插件动作，可能远超 60s（实测一次采集 + 推送约 63s）
  'workflow.run',
  'workflow.trigger',
])

function androidTimeoutOf(method: string): number | null {
  if (ANDROID_NO_TIMEOUT.has(method)) return null
  if (ANDROID_LONG_CALLS.has(method)) return ANDROID_LONG_CALL_TIMEOUT_MS
  return ANDROID_CALL_TIMEOUT_MS
}

function ensureAndroidChannel() {
  const target = window as AndroidWindow
  if (target.__lifeboardResolve) return
  target.__lifeboardResolve = (id, response) => {
    const pending = pendingCalls.get(id)
    // 已超时清理过的请求：晚到结果直接忽略
    if (!pending) return
    pendingCalls.delete(id)
    if (pending.timer) clearTimeout(pending.timer)
    try {
      const parsed = JSON.parse(response) as
        | { ok: true; result: unknown }
        | { ok: false; error: { code: string; message: string } }
      if (parsed.ok) pending.resolve(parsed.result)
      else pending.reject(new Error(`${parsed.error.code}：${parsed.error.message}`))
    } catch (error) {
      pending.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }
}

/**
 * 等待宿主注入主页面令牌（1.6）。
 *
 * 页面脚本理论上晚于 `onPageStarted` 注入，但两者都是异步的；首屏的几个
 * `settings.get` 可能抢在注入之前。这里短暂重试而不是直接失败，避免
 * 「偶发白屏/主题没生效」。超过约 500ms 仍没有令牌就明确报错。
 */
async function androidBridgeToken(): Promise<string> {
  const target = window as AndroidWindow
  for (let attempt = 0; attempt < 20; attempt++) {
    const token = target.__lifeboardBridgeToken
    if (token) return token
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('安卓桥未授权：缺少主页面令牌')
}

/**
 * 安卓壳（M3）的桥。
 *
 * `@JavascriptInterface` 的方法只能同步返回，而宿主侧是挂起函数，
 * 所以约定成「发出 id → 宿主 evaluateJavascript 调 `__lifeboardResolve`」。
 * 响应体与桌面壳完全一致，前端不需要知道自己在哪个壳里。
 */
const androidBridge: NativeBridge = {
  async call(method: string, params?: unknown): Promise<unknown> {
    const target = androidNativeOf(window)
    if (!target) {
      throw new Error('安卓桥未注入：window.lifeboardNative 不存在')
    }
    // 令牌由宿主逐次校验；iframe / 外部页面拿不到，调用会被拒
    const token = await androidBridgeToken()
    return new Promise((resolve, reject) => {
      ensureAndroidChannel()
      const id = String(++callSeq)
      const timeoutMs = androidTimeoutOf(method)
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              if (!pendingCalls.delete(id)) return
              reject(new Error(`安卓桥调用超时（${Math.round(timeoutMs / 1000)}s 未返回）`))
            }, timeoutMs)
      pendingCalls.set(id, { resolve, reject, timer })
      try {
        target.call(token, id, method, JSON.stringify(params ?? null))
      } catch (error) {
        // 同步抛错（序列化失败、注入对象异常）也要清理在途表
        pendingCalls.delete(id)
        if (timer) clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  },

  on(event: string, handler: BridgeHandler) {
    return addEventHandler(event, handler)
  },
}

/** Tauri 壳（Phase 4）的桥：官方 invoke + 全局事件通道。 */
type TauriEnvelope =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } }

/** 全局事件监听只注册一次；同一 Promise 复用，避免重复 listen */
let tauriChannelReady: Promise<void> | null = null

/**
 * 建立 Tauri 事件通道并完成 UI ready 握手（Phase 4.3）。
 *
 * 顺序不能反：先用官方 `listen` 注册 `lifeboard:bridge`，再调用管理命令
 * `shell_frontend_ready`。Rust 在收到 ready 前会缓冲业务事件，早于监听注册
 * 补发就会丢失——而 `BridgeEventBus` 本身没有 replay。
 */
function ensureTauriEventChannel(): void {
  if (tauriChannelReady) return
  tauriChannelReady = (async () => {
    try {
      await listen<{ event: string; payload: unknown }>('lifeboard:bridge', (event) => {
        const data = event.payload
        if (!data || typeof data.event !== 'string') return
        eventHandlers.get(data.event)?.forEach((handler) => handler(data.payload))
      }, { target: { kind: 'Webview', label: 'main' } })
      // 管理命令，不进 bridge_call 白名单
      await invoke('shell_frontend_ready')
    } catch (error) {
      // 注册失败要可见；不制造未处理的 rejection
      console.error('[tauri] 事件通道初始化失败', error)
      tauriChannelReady = null
    }
  })()
}

const tauriBridge: NativeBridge = {
  async call(method: string, params?: unknown): Promise<unknown> {
    ensureTauriEventChannel()
    // 传输层失败会 reject；业务失败在 envelope 里以 ok:false 返回
    const envelope = await invoke<TauriEnvelope>('bridge_call', {
      method,
      params: params ?? null,
    })
    if (envelope?.ok === true) return envelope.result
    if (envelope && 'error' in envelope) {
      throw new Error(`${envelope.error.code}：${envelope.error.message}`)
    }
    throw new Error('业务桥返回未知错误')
  },

  on(event: string, handler: BridgeHandler) {
    ensureTauriEventChannel()
    return addEventHandler(event, handler)
  },
}

function native(): NativeBridge {
  if (window.lifeboard) return window.lifeboard
  // Tauri（Phase 4）：用官方 isTauri()，不再依赖 window.__TAURI__ 是否存在
  if (isTauri()) {
    ensureTauriEventChannel()
    return tauriBridge
  }
  // 桌面（M2）：JCEF 在页面上下文创建时就注入 cefQuery，早于任何页面脚本，
  // 不存在「注入晚于前端探测」的竞态
  if (cefQueryOf(window)) {
    ensureEventChannel()
    return desktopBridge
  }
  // 安卓（M3）：addJavascriptInterface 在页面加载前就可用，同样没有竞态
  if (androidNativeOf(window)) {
    ensureEventChannel()
    ensureAndroidChannel()
    return androidBridge
  }
  return mockBridge
}

export const bridge = {
  /** 调用一个宿主方法。失败时抛出带方法名的错误，便于前端定位 */
  async call<M extends BridgeMethod>(
    method: M,
    params: BridgeMethods[M]['params'],
  ): Promise<BridgeMethods[M]['result']> {
    try {
      const result = (await native().call(method, params)) as BridgeMethods[M]['result']
      // 只广播成功调用：自动同步据此识别「用户改过数据」，失败调用不该触发上传
      if (typeof window !== 'undefined') {
        const settingKey =
          method === 'settings.set' ? (params as BridgeMethods['settings.set']['params']).key : undefined
        window.dispatchEvent(new CustomEvent('lb:bridge-call', { detail: { method, settingKey } }))
        const cancelled = result && typeof result === 'object' && 'cancelled' in result && result.cancelled
        if (!cancelled && (method === 'sync.run' || method === 'sync.restore' || method === 'sync.restore.local')) {
          window.dispatchEvent(new Event('lb:sync-applied'))
        }
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`[${method}] ${message}`)
    }
  },

  /** 订阅宿主推送。返回取消订阅函数 */
  on(event: string, handler: (payload: unknown) => void): Unsubscribe {
    return native().on(event, handler)
  },

  /** 当前是否跑在真实宿主里（用于界面上提示「浏览器调试模式」） */
  isNative(): boolean {
    return (
      window.lifeboard != null ||
      isTauri() ||
      cefQueryOf(window) != null ||
      androidNativeOf(window) != null
    )
  },
}

// Tauri 下页面加载即建立事件通道并完成 UI ready；浏览器调试不触发
if (isTauri()) ensureTauriEventChannel()
