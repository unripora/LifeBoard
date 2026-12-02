import { useEffect, useMemo } from 'react'
import type { EChartsCoreOption } from 'echarts/core'
import type { TrendDayDto, TrendPageDto, TrendTaskDto } from '../bridge/types'
import { Card, PageTitle } from '../components/Card'
import { EChart } from '../components/EChart'
import { useChartTokens, type ChartTokens } from '../theme/chartTokens'
import { useTrend, type TrendRange } from '../store/trend'

const RANGES: Array<{ value: TrendRange; label: string }> = [
  { value: 'WEEK', label: '本周' },
  { value: 'MONTH', label: '本月' },
]

/** 整数不带小数，小数保留一位，与 Compose 的 `trimNumber` 一致 */
function trimNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

/** 分钟数格式化为「x 小时 y 分」，与 Kotlin `formatMinutes` 一致 */
function formatMinutes(minutes: number): string {
  if (minutes <= 0) return '0 分钟'
  const total = Math.floor(minutes)
  const hours = Math.floor(total / 60)
  const mins = total % 60
  return hours > 0 ? `${hours} 小时 ${mins} 分` : `${mins} 分钟`
}

/**
 * 趋势页（S4）。
 *
 * 结构对照 `TrendScreen`：区间切换 → 汇总 → 每日得分柱状 → 分任务达成率 → 屏幕时长。
 * 所有数字都来自 `trend.page`，前端不做二次统计——两端口径一旦分叉，
 * 用户会先怀疑数据而不是界面。
 */
export function TrendPage() {
  const range = useTrend((s) => s.range)
  const data = useTrend((s) => s.data)
  const loading = useTrend((s) => s.loading)
  const error = useTrend((s) => s.error)
  const load = useTrend((s) => s.load)
  const tokens = useChartTokens()

  useEffect(() => {
    void load()
  }, [load])

  if (error) return <div className="lb-form-error">加载失败：{error}</div>

  return (
    <div>
      <PageTitle>趋势</PageTitle>

      <div className="lb-chiprow">
        {RANGES.map((item) => (
          <button
            key={item.value}
            type="button"
            className={`lb-chip${range === item.value ? ' lb-chip-active' : ''}`}
            onClick={() => void load(item.value)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {!data ? (
        <div className="lb-card-muted">正在统计…</div>
      ) : (
        <div className="lb-stack">
          <SummaryCard data={data} />
          <DailyChartCard daily={data.daily} range={data.range} tokens={tokens} />
          <TaskRankCard tasks={data.tasks} />
          {data.screenTime && <ScreenTimeCard data={data} />}
          {loading && <div className="lb-card-muted">正在统计…</div>}
        </div>
      )}
    </div>
  )
}

function SummaryCard({ data }: { data: TrendPageDto }) {
  const stats = [
    { label: '累计得分', value: trimNumber(data.summary.totalScore) },
    { label: '日均得分', value: data.summary.averageScore.toFixed(1) },
    { label: '平均完成率', value: `${Math.round(data.summary.averageCompletion * 100)}%` },
    { label: '全达成天数', value: String(data.summary.perfectDays) },
  ]
  return (
    <Card>
      <strong>区间汇总</strong>
      <div className="lb-stats-grid">
        {stats.map((stat) => (
          <div key={stat.label} className="lb-stat-cell">
            <div className="lb-stat-value">{stat.value}</div>
            <div className="lb-card-muted">{stat.label}</div>
          </div>
        ))}
      </div>
    </Card>
  )
}

function DailyChartCard({
  daily,
  range,
  tokens,
}: {
  daily: TrendDayDto[]
  range: string
  tokens: ChartTokens
}) {
  const option = useMemo(() => dailyOption(daily, range, tokens), [daily, range, tokens])

  return (
    <Card>
      <strong>每日得分</strong>
      {daily.length === 0 ? (
        <div className="lb-card-muted lb-mt-2">
          暂无数据
        </div>
      ) : (
        <>
          <EChart option={option} className="lb-chart-summary" />
          <div className="lb-card-muted">
            {range === 'WEEK' ? '周一至今日' : '近 30 天（仅标注周一日期）'}
          </div>
        </>
      )}
    </Card>
  )
}

function dailyOption(daily: TrendDayDto[], range: string, tokens: ChartTokens): EChartsCoreOption {
  const primary = tokens.series[0]
  const textColor = tokens.text
  const month = range === 'MONTH'
  return {
    grid: { left: 36, right: 12, top: 16, bottom: 30 },
    tooltip: {
      trigger: 'axis',
      formatter: (items: unknown) => {
        const list = items as Array<{ dataIndex: number }>
        const index = list[0]?.dataIndex ?? 0
        const day = daily[index]
        if (!day) return ''
        return `${day.date}<br/>得分 ${trimNumber(day.score)}<br/>达成率 ${Math.round(
          day.completion * 100,
        )}%`
      },
    },
    xAxis: {
      type: 'category',
      data: daily.map((day) => day.date.slice(5)),
      axisLabel: { color: textColor, interval: month ? 6 : 0 },
      axisTick: { show: false },
      axisLine: { lineStyle: { color: textColor } },
    },
    yAxis: {
      type: 'value',
      axisLabel: { color: textColor },
      splitLine: { lineStyle: { color: tokens.grid } },
    },
    series: [
      {
        type: 'bar',
        data: daily.map((day) => day.score),
        itemStyle: { color: primary, borderRadius: [3, 3, 0, 0] },
        barMaxWidth: 22,
      },
    ],
  }
}

function TaskRankCard({ tasks }: { tasks: TrendTaskDto[] }) {
  return (
    <Card>
      <strong>分任务达成率</strong>
      {tasks.length === 0 ? (
        <div className="lb-card-muted lb-mt-2">
          还没有任务
        </div>
      ) : (
        <div className="lb-stack lb-mt-3">
          {tasks.map((task) => (
            <div key={task.id}>
              <div className="lb-windowrow lb-items-baseline">
                <strong className="lb-text-strong">
                  {task.title}
                  {task.enabled ? '' : '（已停用）'}
                </strong>
                <span className="lb-card-muted">
                  {task.completedDays}/{task.totalDays} · {Math.round(task.rate * 100)}%
                </span>
              </div>
              <div className="lb-progress lb-progress-sm">
                <div
                  className="lb-progress-fill"
                  style={{ width: `${Math.max(0, Math.min(1, task.rate)) * 100}%` }}
                />
              </div>
              <div className="lb-card-muted">
                当前连击 {task.currentStreak} 天 · 最长 {task.bestStreak} 天
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}

function ScreenTimeCard({ data }: { data: TrendPageDto }) {
  const screenTime = data.screenTime
  if (!screenTime) return null
  const weekMax = Math.max(1, ...screenTime.weekDaily.map((day) => day.minutes))

  return (
    <Card>
      <strong>屏幕使用时长</strong>
      {!screenTime.hasPermission ? (
        <div className="lb-card-muted lb-mt-2">
          当前没有屏幕使用时长授权，无法统计
        </div>
      ) : (
        <>
          <div className="lb-windowrow lb-mt-3">
            <div>
              <div className="lb-stat-value">
                {formatMinutes(screenTime.todayMinutes)}
              </div>
              <div className="lb-card-muted">今日</div>
            </div>
            <div>
              <div className="lb-stat-value">
                {formatMinutes(screenTime.weekMinutes)}
              </div>
              <div className="lb-card-muted">本周</div>
            </div>
          </div>

          {screenTime.weekDaily.length > 0 && (
            <div className="lb-trend-bars">
              {screenTime.weekDaily.map((day) => (
                <div
                  key={day.date}
                  title={`${day.date} ${formatMinutes(day.minutes)}`}
                  className="lb-trend-bar"
                  style={{ height: `${Math.max(4, (day.minutes / weekMax) * 100)}%` }}
                />
              ))}
            </div>
          )}

          {screenTime.appUsage.length > 0 && (
            <div className="lb-stack-sm lb-mt-3">
              {screenTime.appUsage.map((app) => (
                <div key={app.packageName} className="lb-windowrow">
                  <span>{app.label || app.packageName}</span>
                  <span className="lb-card-muted">{formatMinutes(app.minutes)}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Card>
  )
}
