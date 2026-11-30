import { useEffect, useRef } from 'react'
import * as echarts from 'echarts'
import type { TrendDayDto, TrendPageDto, TrendTaskDto } from '../bridge/types'
import { Card, PageTitle } from '../components/Card'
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

function cssVar(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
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
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <SummaryCard data={data} />
          <DailyChartCard daily={data.daily} range={data.range} />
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
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
          gap: 8,
          marginTop: 10,
        }}
      >
        {stats.map((stat) => (
          <div key={stat.label} style={{ textAlign: 'center' }}>
            <div style={{ fontSize: 18, fontWeight: 650 }}>{stat.value}</div>
            <div className="lb-card-muted">{stat.label}</div>
          </div>
        ))}
      </div>
    </Card>
  )
}

function DailyChartCard({ daily, range }: { daily: TrendDayDto[]; range: string }) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const element = ref.current
    if (!element || daily.length === 0) return
    const chart = echarts.init(element)
    const primary = cssVar('--primary', '#4f8cff')
    const textColor = cssVar('--on-surface-variant', '#888')
    const month = range === 'MONTH'
    chart.setOption({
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
        splitLine: { lineStyle: { color: 'rgba(0,0,0,0.06)' } },
      },
      series: [
        {
          type: 'bar',
          data: daily.map((day) => day.score),
          itemStyle: { color: primary, borderRadius: [3, 3, 0, 0] },
          barMaxWidth: 22,
        },
      ],
    })
    const onResize = () => chart.resize()
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      chart.dispose()
    }
  }, [daily, range])

  return (
    <Card>
      <strong>每日得分</strong>
      {daily.length === 0 ? (
        <div className="lb-card-muted" style={{ marginTop: 8 }}>
          暂无数据
        </div>
      ) : (
        <>
          <div ref={ref} style={{ width: '100%', height: 180, marginTop: 8 }} />
          <div className="lb-card-muted">
            {range === 'WEEK' ? '周一至今日' : '近 30 天（仅标注周一日期）'}
          </div>
        </>
      )}
    </Card>
  )
}

function TaskRankCard({ tasks }: { tasks: TrendTaskDto[] }) {
  return (
    <Card>
      <strong>分任务达成率</strong>
      {tasks.length === 0 ? (
        <div className="lb-card-muted" style={{ marginTop: 8 }}>
          还没有任务
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 10 }}>
          {tasks.map((task) => (
            <div key={task.id}>
              <div className="lb-windowrow" style={{ alignItems: 'baseline' }}>
                <strong style={{ fontWeight: 600 }}>
                  {task.title}
                  {task.enabled ? '' : '（已停用）'}
                </strong>
                <span className="lb-card-muted">
                  {task.completedDays}/{task.totalDays} · {Math.round(task.rate * 100)}%
                </span>
              </div>
              <div className="lb-progress" style={{ height: 6 }}>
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
        <div className="lb-card-muted" style={{ marginTop: 8 }}>
          当前没有屏幕使用时长授权，无法统计
        </div>
      ) : (
        <>
          <div className="lb-windowrow" style={{ marginTop: 10 }}>
            <div>
              <div style={{ fontSize: 18, fontWeight: 650 }}>
                {formatMinutes(screenTime.todayMinutes)}
              </div>
              <div className="lb-card-muted">今日</div>
            </div>
            <div>
              <div style={{ fontSize: 18, fontWeight: 650 }}>
                {formatMinutes(screenTime.weekMinutes)}
              </div>
              <div className="lb-card-muted">本周</div>
            </div>
          </div>

          {screenTime.weekDaily.length > 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'flex-end',
                gap: 4,
                height: 80,
                marginTop: 12,
              }}
            >
              {screenTime.weekDaily.map((day) => (
                <div
                  key={day.date}
                  title={`${day.date} ${formatMinutes(day.minutes)}`}
                  style={{
                    flex: 1,
                    height: `${Math.max(4, (day.minutes / weekMax) * 100)}%`,
                    background: 'var(--primary)',
                    borderRadius: 3,
                    opacity: 0.75,
                  }}
                />
              ))}
            </div>
          )}

          {screenTime.appUsage.length > 0 && (
            <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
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
