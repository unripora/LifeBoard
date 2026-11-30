import type { PluginNodeDto } from '../bridge/types'

/**
 * 插件内置图表（M5b-E）。
 *
 * 折线/柱状用 SVG 自绘，环形用 SVG 圆环：插件只说「画什么数据」，
 * 颜色、尺寸、留白全部由宿主决定，与 Compose 版的分工一致。
 */
export function PluginChart({ node }: { node: PluginNodeDto }) {
  const spec = node.spec
  if (!spec) return null
  if (spec.kind === 'ring') {
    const fraction = Math.min(Math.max(spec.fraction ?? 0, 0), 1)
    const radius = 42
    const circumference = 2 * Math.PI * radius
    return (
      <div className="lb-node-ring">
        <svg
          viewBox="0 0 100 100"
          width="120"
          height="120"
          role="img"
          aria-label={spec.centerText ?? '进度'}
        >
          <circle cx="50" cy="50" r={radius} fill="none" stroke="var(--surface-variant)" strokeWidth="10" />
          <circle
            cx="50"
            cy="50"
            r={radius}
            fill="none"
            stroke="var(--primary)"
            strokeWidth="10"
            strokeLinecap="round"
            strokeDasharray={`${circumference * fraction} ${circumference}`}
            transform="rotate(-90 50 50)"
          />
          <text x="50" y="54" textAnchor="middle" className="lb-node-ring-text">
            {spec.centerText ?? ''}
          </text>
        </svg>
        {spec.subtitle ? <div className="lb-node-hint">{spec.subtitle}</div> : null}
      </div>
    )
  }

  const points = spec.kind === 'bar' ? spec.bars ?? [] : spec.points ?? []
  const series = spec.series ?? []
  if (points.length === 0 && series.length === 0) {
    return <div className="lb-node-hint">暂无数据</div>
  }

  if (spec.kind === 'bar') {
    return <Bars points={points} highlightIndex={spec.highlightIndex ?? -1} unit={spec.unit ?? ''} />
  }
  return <Lines points={points} series={series} unit={spec.unit ?? ''} />
}

function Bars({
  points,
  highlightIndex,
  unit,
}: {
  points: { label: string; value: number }[]
  highlightIndex: number
  unit: string
}) {
  const max = Math.max(...points.map((point) => Math.abs(point.value)), 1)
  return (
    <div className="lb-node-bars" title={unit ? `单位：${unit}` : undefined}>
      {points.map((point, index) => (
        <div className="lb-node-bar" key={`${point.label}-${index}`}>
          <div
            className={`lb-node-bar-fill${index === highlightIndex ? ' lb-node-bar-active' : ''}`}
            style={{ height: `${Math.round((Math.abs(point.value) / max) * 80) + 4}%` }}
          />
          <span className="lb-node-hint">{point.label}</span>
        </div>
      ))}
    </div>
  )
}

const SERIES_COLORS = ['var(--primary)', '#f2a350', '#66c2a5', '#e06c75']

function Lines({
  points,
  series,
  unit,
}: {
  points: { label: string; value: number }[]
  series: { name: string; points: { label: string; value: number }[] }[]
  unit: string
}) {
  const all = series.length > 0 ? series.map((item) => item.points) : [points]
  const values = all.flat().map((point) => point.value)
  const max = Math.max(...values, 1)
  const min = Math.min(...values, 0)
  const span = max - min || 1
  const width = 320
  const height = 120
  const toPolyline = (data: { value: number }[]) =>
    data
      .map((point, index) => {
        const x = data.length <= 1 ? width / 2 : (index / (data.length - 1)) * width
        const y = height - ((point.value - min) / span) * (height - 12) - 6
        return `${x.toFixed(1)},${y.toFixed(1)}`
      })
      .join(' ')

  return (
    <div className="lb-node-lines" title={unit ? `单位：${unit}` : undefined}>
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label="趋势图">
        {all.map((data, index) => (
          <polyline
            key={index}
            points={toPolyline(data)}
            fill="none"
            stroke={SERIES_COLORS[index % SERIES_COLORS.length]}
            strokeWidth="2"
          />
        ))}
      </svg>
      {series.length > 1 ? (
        <div className="lb-node-legend">
          {series.map((item, index) => (
            <span key={item.name} className="lb-node-hint">
              <span
                className="lb-node-legend-dot"
                style={{ background: SERIES_COLORS[index % SERIES_COLORS.length] }}
              />
              {item.name}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}
