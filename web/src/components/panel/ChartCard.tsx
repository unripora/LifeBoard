import { useEffect, useRef } from 'react'
import * as echarts from 'echarts'
import type { ChartCardDataDto, ChartModelDto, ChartSeriesDto } from '../../bridge/types'
import { Card } from '../Card'

/** 卡片类型展示名，与 Kotlin `ChartType.displayName()` 一致 */
const TYPE_LABELS: Record<string, string> = {
  LINE: '折线图',
  COLUMN: '柱状图',
  AREA: '面积图',
  SCATTER: '散点图',
  PIE: '饼图',
  RING: '环形进度',
  HEATMAP: '热力图',
}

const TIME_SERIES = new Set(['LINE', 'COLUMN', 'AREA', 'SCATTER'])

const PALETTE = ['#4f8cff', '#f2a350', '#66c2a5', '#e06c75', '#a37acc']

function cssVar(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

/** 整数不带小数，小数保留一位，与 Compose 的方块数字一致 */
function trim(value: number): string {
  if (Number.isInteger(value)) return String(value)
  return String(Math.round(value * 10) / 10)
}

/**
 * 图表卡（M5b-D）。
 *
 * 与 Compose 版同一份读数（`ChartCardDataDto`），差别只在绘制库：
 * Compose 自绘，Web 用 ECharts。状态文案与「配置损坏 / 无数据 / 部分序列失败」
 * 三类提示保持同义，用户在两端的理解不会分叉。
 */
export function ChartCard({ data }: { data?: ChartCardDataDto }) {
  const title = data?.title?.trim() || TYPE_LABELS[data?.chartType ?? ''] || '自定义图表'
  const compact = data?.density === 'COMPACT'
  const timeSeries = data != null && TIME_SERIES.has(data.chartType)

  return (
    <Card>
      <div className="lb-card-head">
        <strong className="lb-card-title">{title}</strong>
        <span className="lb-card-aside">{TYPE_LABELS[data?.chartType ?? ''] ?? ''}</span>
      </div>

      {!data ? (
        <div className="lb-card-muted">正在读取…</div>
      ) : data.configError || data.state === 'CONFIG_ERROR' ? (
        <div className="lb-form-error">图表配置已损坏，请重新配置这张卡</div>
      ) : data.state === 'NO_DATA' || data.state === 'SOURCE_UNAVAILABLE' ? (
        <div className="lb-card-muted">{data.message ?? '所选时间窗内没有可显示的数据'}</div>
      ) : compact && timeSeries ? (
        <CompactChart data={data} />
      ) : (
        <EChart data={data} />
      )}

      {data?.model?.warnings.map((warning, index) => (
        <div className="lb-chart-warning" key={`${warning}-${index}`}>
          {warning}
        </div>
      ))}
      {data?.message && data.state === 'OK' ? (
        <div className="lb-chart-warning">{data.message}</div>
      ) : null}
    </Card>
  )
}

/** 方块密度：大数字 + 迷你趋势，省掉坐标轴与图例 */
function CompactChart({ data }: { data: ChartCardDataDto }) {
  const first = data.model?.series[0]
  const latest = first?.points[first.points.length - 1]
  return (
    <div className="lb-chart-compact">
      <div className="lb-chart-compact-number">
        <div className="lb-chart-compact-value">{latest ? trim(latest.value) : '—'}</div>
        <div className="lb-chart-compact-unit">{first?.unit ?? ''}</div>
      </div>
      <div className="lb-chart-compact-trend">
        <EChart data={data} mini />
      </div>
    </div>
  )
}

function EChart({ data, mini = false }: { data: ChartCardDataDto; mini?: boolean }) {
  const host = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const element = host.current
    if (!element) return
    const chart = echarts.init(element)
    chart.setOption(buildOption(data, mini))
    const onResize = () => chart.resize()
    window.addEventListener('resize', onResize)
    // 卡片改宽、侧栏调宽都不会触发 window resize，用容器观察兜住这两种情况
    const observer = new ResizeObserver(onResize)
    observer.observe(element)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', onResize)
      chart.dispose()
    }
  }, [data, mini])

  return <div ref={host} className={mini ? 'lb-chart-mini' : 'lb-chart-box'} />
}

/** 把序列点按日期对齐到逐日横轴；缺失日期留空洞，让断档在图上真的断开 */
function alignedValues(series: ChartSeriesDto, xLabels: string[]): (number | null)[] {
  const byDate = new Map(series.points.map((point) => [point.date, point.value]))
  return xLabels.map((date) => {
    const value = byDate.get(date)
    return value == null ? null : value
  })
}

function buildOption(data: ChartCardDataDto, mini: boolean): echarts.EChartsOption {
  const textColor = mini ? 'transparent' : cssVar('--on-surface-variant', '#888')
  const lineColor = cssVar('--outline-variant', '#ddd')

  if (data.chartType === 'PIE') {
    return {
      color: PALETTE,
      tooltip: mini ? undefined : { trigger: 'item' },
      legend: mini ? undefined : { bottom: 0, textStyle: { color: textColor } },
      series: [
        {
          type: 'pie',
          radius: ['42%', '70%'],
          center: ['50%', '46%'],
          label: { formatter: '{b}\n{d}%' },
          data: (data.categories ?? []).map((item) => ({ name: item.label, value: item.value })),
        },
      ],
    }
  }

  if (data.chartType === 'RING') {
    const series = data.model?.series[0]
    const current = series?.points[series.points.length - 1]?.value ?? 0
    const target = data.ringTarget
    const remain = target && target > 0 ? Math.max(0, target - current) : 0
    const unit = series?.unit ?? ''
    return {
      color: [cssVar('--primary', '#4f8cff'), lineColor],
      title: {
        text: `${trim(current)}${unit ? ` ${unit}` : ''}`,
        subtext: target ? `目标 ${trim(target)}${unit ? ` ${unit}` : ''}` : '未设置目标',
        left: 'center',
        top: '38%',
        textStyle: { fontSize: 18, color: cssVar('--on-surface', '#222') },
        subtextStyle: { fontSize: 11, color: textColor },
      },
      series: [
        {
          type: 'pie',
          radius: ['66%', '86%'],
          center: ['50%', '50%'],
          silent: true,
          label: { show: false },
          data: target
            ? [
                { name: '当前', value: current },
                { name: '剩余', value: remain },
              ]
            : [{ name: '当前', value: 1 }],
        },
      ],
    }
  }

  if (data.chartType === 'HEATMAP') {
    const model = data.model
    if (!model || model.series.length === 0) return emptyOption('所选时间窗内没有可显示的数据')
    const points = model.series[0].points
    const weekCount = Math.max(1, Math.ceil(model.xLabels.length / 7))
    const weekLabels = Array.from({ length: weekCount }, (_, index) => `第${index + 1}周`)
    const weekday = ['一', '二', '三', '四', '五', '六', '日']
    const values = points.map((point) => {
      const index = model.xLabels.indexOf(point.date)
      // getDay() 0=周日 → 周一为 0
      const day = (new Date(point.date).getDay() + 6) % 7
      return [Math.floor(Math.max(0, index) / 7), day, point.value] as number[]
    })
    const max = points.reduce((top, point) => Math.max(top, point.value), 1)
    return {
      tooltip: { position: 'top' },
      visualMap: {
        min: 0,
        max,
        show: false,
        inRange: { color: ['#e8f0ff', cssVar('--primary', '#4f8cff')] },
      },
      xAxis: { type: 'category', data: weekLabels, splitArea: { show: true } },
      yAxis: { type: 'category', data: weekday, splitArea: { show: true } },
      grid: { left: 36, right: 12, top: 12, bottom: 24 },
      series: [{ type: 'heatmap', data: values, label: { show: false } }],
    }
  }

  const model: ChartModelDto | null | undefined = data.model
  if (!model || model.series.length === 0) return emptyOption('所选时间窗内没有可显示的数据')
  return cartesianOption(model, data.chartType, mini)
}

function emptyOption(message: string): echarts.EChartsOption {
  return {
    title: {
      text: message,
      left: 'center',
      top: 'middle',
      textStyle: { fontSize: 12, color: cssVar('--on-surface-variant', '#888'), fontWeight: 'normal' },
    },
  }
}

function cartesianOption(
  model: ChartModelDto,
  chartType: string,
  mini: boolean,
): echarts.EChartsOption {
  const textColor = mini ? 'transparent' : cssVar('--on-surface-variant', '#888')
  const lineColor = cssVar('--outline-variant', '#ddd')
  const hasRight = model.series.some((series) => series.axis === 'RIGHT')

  const series: echarts.SeriesOption[] = model.series.map((item, index) => {
    const data = alignedValues(item, model.xLabels)
    const color = PALETTE[index % PALETTE.length]
    const common = {
      name: item.label,
      yAxisIndex: item.axis === 'RIGHT' ? 1 : 0,
      itemStyle: { color },
    }
    if (chartType === 'COLUMN') {
      return { ...common, type: 'bar', data }
    }
    if (chartType === 'SCATTER') {
      return { ...common, type: 'scatter', data, symbolSize: 6 }
    }
    return {
      ...common,
      type: 'line',
      data,
      smooth: false,
      showSymbol: false,
      // 缺口处不连线：与 Compose 的「断档断开」一致
      connectNulls: false,
      areaStyle: chartType === 'AREA' ? { opacity: 0.18 } : undefined,
    }
  })

  return {
    color: PALETTE,
    tooltip: mini ? undefined : { trigger: 'axis' },
    legend: !mini && model.showLegend ? { bottom: 0, textStyle: { color: textColor } } : undefined,
    grid: mini
      ? { left: 0, right: 0, top: 4, bottom: 0 }
      : { left: 44, right: hasRight ? 44 : 16, top: 16, bottom: model.showLegend ? 44 : 24 },
    xAxis: {
      type: 'category',
      data: model.xLabels,
      show: !mini,
      axisLabel: { color: textColor, hideOverlap: true },
      axisLine: { lineStyle: { color: lineColor } },
    },
    yAxis: [
      {
        type: 'value',
        show: !mini,
        name: model.leftUnit ?? undefined,
        axisLabel: { color: textColor },
        splitLine: { lineStyle: { color: lineColor, type: 'dashed' } },
      },
      ...(hasRight
        ? [
            {
              type: 'value' as const,
              show: !mini,
              name: model.rightUnit ?? undefined,
              axisLabel: { color: textColor },
              splitLine: { show: false },
            },
          ]
        : []),
    ],
    series,
  }
}
