import { useState, type ReactNode } from 'react'
import type {
  MetricReadingDto,
  PanelOverviewDto,
  PanelTaskRowDto,
  SourceHealthDto,
  WeekScoreDto,
} from '../../bridge/types'
import { Card } from '../Card'

/** 卡片类型展示名，与 Kotlin `DashboardCards.labelOf` 保持一致 */
export const CARD_LABELS: Record<string, string> = {
  SCORE: '今日得分',
  TODO: '今日待办',
  WEEK: '本周得分',
  SOURCE_HEALTH: '数据源状态',
  METRIC: '指标',
  CHART: '自定义图表',
  PLUGIN_WIDGET: '插件卡片',
  RESOURCE: '资源占用',
}

export function labelOf(type: string): string {
  return CARD_LABELS[type] ?? type
}

function Muted({ children }: { children: ReactNode }) {
  return <div className="lb-card-muted">{children}</div>
}

/** 去掉无意义的小数位：3.0 → 3，3.5 → 3.5 */
function trimScore(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function formatValue(value: number, unit: string): string {
  const number = Number.isInteger(value) ? String(value) : value.toFixed(1)
  return unit ? `${number} ${unit}` : number
}

function formatMinute(minuteOfDay: number): string {
  const hour = String(Math.floor(minuteOfDay / 60)).padStart(2, '0')
  const minute = String(minuteOfDay % 60).padStart(2, '0')
  return `${hour}:${minute}`
}

function Progress({ value, height }: { value: number; height: number }) {
  const percent = Math.max(0, Math.min(1, value)) * 100
  return (
    <div className="lb-progress" style={{ height }}>
      <div className="lb-progress-fill" style={{ width: `${percent}%` }} />
    </div>
  )
}

/** 今日得分卡；「重新判定」由页面注入（M5b-C） */
export function ScoreCard({
  overview,
  onReevaluate,
}: {
  overview: PanelOverviewDto | null
  onReevaluate?: () => void
}) {
  if (!overview) return <CardShell title="今日得分"><Muted>正在读取…</Muted></CardShell>
  const rate = overview.totalWeight > 0 ? overview.weightedScore / overview.totalWeight : 0
  return (
    <CardShell title="今日得分">
      <div className="lb-score-row">
        <span className="lb-score-value">{trimScore(overview.weightedScore)}</span>
        <span className="lb-score-total">/ {trimScore(overview.totalWeight)}</span>
      </div>
      <Progress value={rate} height={8} />
      <Muted>
        {overview.date} · 完成 {overview.completedCount}/{overview.activeCount} · 最长连击{' '}
        {overview.bestCurrentStreak} 天
      </Muted>
      <div className="lb-card-actions">
        <button className="lb-btn lb-btn-mini" onClick={onReevaluate}>
          重新判定
        </button>
      </div>
    </CardShell>
  )
}

/** 待办卡上的动作；由 `PanelPage` 注入，卡片本身不碰桥 */
export interface TodoActions {
  add: () => void
  markDone: (taskId: number) => void
  toggle: (taskId: number, enabled: boolean) => void
  edit: (taskId: number) => void
  remove: (taskId: number) => void
}

/** 今日待办卡（M5b-C 起可完成 / 停用 / 编辑 / 删除 / 新建） */
export function TodoCard({
  overview,
  actions,
}: {
  overview: PanelOverviewDto | null
  actions?: TodoActions
}) {
  if (!overview) return <CardShell title="今日待办"><Muted>正在读取…</Muted></CardShell>
  return (
    <CardShell
      title="今日待办"
      aside={`${overview.completedCount} / ${overview.activeCount}`}
    >
      {overview.rows.length === 0 ? (
        <Muted>还没有任务，先建一个吧</Muted>
      ) : (
        overview.rows.map((row) => (
          <TaskRowView key={row.taskId} row={row} actions={actions} />
        ))
      )}
      {actions && (
        <div className="lb-card-actions">
          <button className="lb-btn lb-btn-mini" onClick={actions.add}>
            ＋ 新建任务
          </button>
        </div>
      )}
    </CardShell>
  )
}

function TaskRowView({ row, actions }: { row: PanelTaskRowDto; actions?: TodoActions }) {
  const dimmed = !row.enabled
  // 删除两段式：第一次点只把按钮改成「确认删除」，避免误触
  const [confirming, setConfirming] = useState(false)
  return (
    <div className="lb-taskrow">
      <div className="lb-taskrow-head">
        <span className={row.completed ? 'lb-task-done' : 'lb-task-todo'}>
          {row.completed ? '✓' : '○'}
        </span>
        <span className="lb-task-title" style={{ opacity: dimmed ? 0.55 : 1 }}>
          {row.title}
        </span>
        {!row.enabled && <span className="lb-pill">已停用</span>}
        <span className="lb-pill">{row.remindLevel}</span>
      </div>
      <Muted>
        {formatMinute(row.windowStartMinute)}–{formatMinute(row.windowEndMinute)} ·{' '}
        {formatValue(row.value, row.unit)} / {formatValue(row.threshold, row.unit)} · 权重{' '}
        {trimScore(row.weight)}
        {row.currentStreak > 0 ? ` · 连击 ${row.currentStreak} 天` : ''}
      </Muted>
      {row.ruleSummary && (
        <div className="lb-task-rule">
          规则：{row.ruleSummary}
          <span className={row.completed ? 'lb-badge-ok' : 'lb-badge-error'}>
            {row.completed ? '已达成' : '未达成'}
          </span>
        </div>
      )}
      <Progress value={row.progress} height={4} />
      {actions && (
        <div className="lb-card-actions">
          {!row.completed && row.enabled && (
            <button className="lb-btn lb-btn-mini" onClick={() => actions.markDone(row.taskId)}>
              完成
            </button>
          )}
          <button
            className="lb-btn lb-btn-mini"
            onClick={() => actions.toggle(row.taskId, !row.enabled)}
          >
            {row.enabled ? '停用' : '启用'}
          </button>
          <button className="lb-btn lb-btn-mini" onClick={() => actions.edit(row.taskId)}>
            编辑
          </button>
          <button
            className="lb-btn lb-btn-mini lb-btn-danger"
            onClick={() => {
              if (confirming) actions.remove(row.taskId)
              else setConfirming(true)
            }}
          >
            {confirming ? '确认删除' : '删除'}
          </button>
        </div>
      )}
    </div>
  )
}

/** 本周得分卡 */
export function WeekCard({ scores }: { scores: WeekScoreDto[] }) {
  return (
    <CardShell title="本周得分">
      {scores.length === 0 ? (
        <Muted>本周暂无数据</Muted>
      ) : (
        <WeekBars scores={scores} />
      )}
    </CardShell>
  )
}

function WeekBars({ scores }: { scores: WeekScoreDto[] }) {
  const max = Math.max(1, ...scores.map((item) => item.value))
  const todayIndex = scores.length - 1
  return (
    <div className="lb-weekbars">
      {scores.map((item, index) => {
        const height = Math.max(0.02, Math.min(1, item.value / max)) * 100
        const isToday = index === todayIndex
        return (
          <div className="lb-weekbar" key={`${item.date}-${item.label}`}>
            <span className="lb-weekbar-value">{trimScore(item.value)}</span>
            <div className="lb-weekbar-track">
              <div
                className="lb-weekbar-fill"
                style={{
                  height: `${height}%`,
                  background: isToday ? 'var(--primary)' : 'color-mix(in srgb, var(--primary) 35%, transparent)',
                }}
              />
            </div>
            <span className="lb-weekbar-label">{item.label}</span>
          </div>
        )
      })}
    </div>
  )
}

/**
 * 数据源状态卡。
 *
 * 空数组时**不能整张 return null**：网格布局是按卡位固定高度画的，
 * 卡片不渲染只会在面板上留一个 4 行高的空洞，看起来像「卡片丢了」。
 * 桌面壳的 `brokenSources` 只列 `healthy = 0` 的插件源（M9 聚合），
 * 因此空数组的语义是「确实没有断源」，但仍要与「还没读到」区分开。
 */
export function SourceHealthCard({
  entries,
  loading = false,
  onOpen,
  onRefresh,
}: {
  entries: SourceHealthDto[]
  /** 读数还没到手：此时空数组不代表「健康」 */
  loading?: boolean
  /** 点「去授权」：actionKey 原样交给宿主跳系统设置（M9） */
  onOpen: (actionKey: string) => void
  /** 重新探测数据源健康度（M9）：重拉面板读数 */
  onRefresh: () => void
}) {
  const aside = (
    <button className="lb-btn lb-btn-ghost lb-btn-mini" onClick={onRefresh}>
      重新检测
    </button>
  )
  if (loading) {
    return (
      <CardShell title="数据源状态" aside={aside}>
        <Muted>正在读取…</Muted>
      </CardShell>
    )
  }
  if (entries.length === 0) {
    // 与有断源时用同一套行版式，避免空态和其他卡片视觉上对不齐
    return (
      <CardShell title="数据源状态" aside={aside}>
        <div className="lb-healthrow">
          <div className="lb-healthrow-main">
            <div className="lb-healthrow-title">
              <span>所有数据源正常</span>
              <span className="lb-pill">无异常</span>
            </div>
            <Muted>最近一次检测未发现断源；插件登录过期、接口变更会在这里列出</Muted>
          </div>
        </div>
      </CardShell>
    )
  }
  return (
    <CardShell title="数据源状态" aside={aside}>
      {entries.map((entry) => {
        const led = healthStateLabel(entry.state)
        return (
          <div className="lb-healthrow" key={`${entry.displayName}-${entry.state}`}>
            <div className="lb-healthrow-main">
              <div className="lb-healthrow-title">
                <span>{entry.displayName}</span>
                <span className={`lb-pill ${led.className}`}>{led.text}</span>
              </div>
              <Muted>{entry.message}</Muted>
            </div>
            {entry.actionKey && (
              <button className="lb-btn" onClick={() => onOpen(entry.actionKey!)}>
                去授权
              </button>
            )}
          </div>
        )
      })}
    </CardShell>
  )
}

/**
 * 断源状态 → 胶囊文案。
 *
 * `DEGRADED` 是桌面壳聚合出来的真实断源（插件登录过期、接口变了、契约不匹配），
 * 必须说「断源」而不是「二期接入」——后者会让人以为功能还没做。
 */
function healthStateLabel(state: string): { text: string; className: string } {
  switch (state) {
    case 'NO_PERMISSION':
      return { text: '缺权限', className: 'lb-pill-warn' }
    case 'DEGRADED':
      return { text: '断源', className: 'lb-pill-danger' }
    case 'NOT_IMPLEMENTED':
      return { text: '未接入', className: '' }
    default:
      return { text: state || '异常', className: 'lb-pill-danger' }
  }
}

/** 指标卡：三态由 Kotlin 侧判定，这里只做展示；「换源」保留卡片位置（S2） */
export function MetricCard({
  reading,
  onChangeSource,
}: {
  reading: MetricReadingDto | undefined
  onChangeSource?: () => void
}) {
  const aside = onChangeSource ? (
    <button className="lb-btn lb-btn-ghost lb-btn-mini" onClick={onChangeSource}>
      换源
    </button>
  ) : undefined

  if (!reading) {
    return (
      <CardShell title="指标" aside={aside}>
        <Muted>正在读取…</Muted>
      </CardShell>
    )
  }
  return (
    <CardShell title={reading.title} aside={aside}>
      {reading.state === 'VALUE' ? (
        <>
          <div className="lb-metric-value">{reading.valueText}</div>
          {reading.fallback && reading.date && <Muted>最近一次：{reading.date}</Muted>}
        </>
      ) : (
        <Muted>
          {reading.state === 'SOURCE_UNAVAILABLE'
            ? '这个数据源已经不存在了，请重新绑定这张卡。'
            : '还没有数据。采集完成后这里会自动更新。'}
        </Muted>
      )}
    </CardShell>
  )
}

/** 统一的卡片外壳：标题 + 右侧附加信息（字符串或操作按钮） */
function CardShell({
  title,
  aside,
  children,
}: {
  title: string
  aside?: ReactNode
  children: ReactNode
}) {
  return (
    <Card>
      <div className="lb-card-head">
        <strong className="lb-card-title">{title}</strong>
        {aside && <span className="lb-card-aside">{aside}</span>}
      </div>
      {children}
    </Card>
  )
}
