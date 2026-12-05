import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { SystemTrimResultDto, SystemUsageDto } from '../../bridge/types'
import { Card } from '../Card'
import { Icon } from '../Icon'
import { useSystemUsage } from './useSystemUsage'

const POP_WIDTH = 320
const POP_MIN_HEIGHT = 360

/** 卡片三段配色：主进程 / 渲染 / GPU */
const SEGMENTS = [
  { key: 'app', label: '主进程', color: 'var(--primary)' },
  { key: 'render', label: '渲染', color: 'color-mix(in srgb, var(--primary) 55%, transparent)' },
  { key: 'gpu', label: 'GPU', color: 'color-mix(in srgb, var(--primary) 28%, transparent)' },
] as const

function mbText(value: number): string {
  return value >= 1024 ? `${(value / 1024).toFixed(1)} GB` : `${value} MB`
}

function segmentMb(usage: SystemUsageDto | null, key: 'app' | 'render' | 'gpu'): number {
  if (!usage) return 0
  if (key === 'app') return usage.appMb
  if (key === 'render') return usage.renderMb
  return usage.gpuMb
}

/**
 * 资源占用卡。
 *
 * 卡片只做总览；点击后在卡片旁边展开无遮罩浮层，分网页 / 组件 / 核心三段，
 * 右上角扫帚执行一次清理。浮层用 portal 挂到 body，避免被卡片自身的
 * `overflow` 裁掉。
 */
export function ResourceCard() {
  const { usage, trimming, trim } = useSystemUsage(2000)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const [result, setResult] = useState<SystemTrimResultDto | null>(null)

  function togglePopover(event: MouseEvent<HTMLButtonElement>) {
    if (anchor) {
      setAnchor(null)
      return
    }
    // 以整张卡片为锚点：按钮在卡片头部，向外找最近的 .lb-card
    const rect = event.currentTarget.closest('.lb-card')?.getBoundingClientRect()
    if (rect) setAnchor(rect)
  }

  async function handleTrim() {
    const next = await trim()
    setResult(next)
    window.setTimeout(() => setResult(null), 2400)
  }

  return (
    <>
      <Card>
        <button
          className="lb-card-head lb-resource-head"
          data-resource-card=""
          onClick={togglePopover}
        >
          <strong className="lb-card-title">资源占用</strong>
          <span className="lb-card-aside">{usage ? mbText(usage.totalMb) : '读取中'}</span>
        </button>
        <div className="lb-resource-bars">
          {SEGMENTS.map((segment) => {
            const value = segmentMb(usage, segment.key)
            const percent = usage && usage.totalMb > 0 ? (value / usage.totalMb) * 100 : 0
            return (
              <div
                key={segment.key}
                className="lb-resource-bar"
                style={{ width: `${percent}%`, background: segment.color }}
                title={`${segment.label} ${mbText(value)}`}
              />
            )
          })}
        </div>
        <div className="lb-card-muted lb-resource-legend">
          {SEGMENTS.map((segment) => (
            <span key={segment.key}>
              {segment.label} {usage ? mbText(segmentMb(usage, segment.key)) : '—'}
            </span>
          ))}
        </div>
        <div className="lb-card-muted">
          {usage
            ? [
                usage.cpuPercent != null ? `CPU ${usage.cpuPercent}%` : null,
                usage.threads != null ? `线程 ${usage.threads}` : null,
                `采样 ${new Date(usage.sampledAt).toLocaleTimeString('zh-CN')}`,
              ]
                .filter(Boolean)
                .join(' · ')
            : '正在读取…'}
        </div>
      </Card>

      {anchor &&
        createPortal(
          <ResourcePopover
            anchor={anchor}
            usage={usage}
            trimming={trimming}
            result={result}
            onTrim={() => void handleTrim()}
            onClose={() => setAnchor(null)}
          />,
          document.body,
        )}
    </>
  )
}

function ResourcePopover({
  anchor,
  usage,
  trimming,
  result,
  onTrim,
  onClose,
}: {
  anchor: DOMRect
  usage: SystemUsageDto | null
  trimming: boolean
  result: SystemTrimResultDto | null
  onTrim: () => void
  onClose: () => void
}) {
  const popRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function onPointerDown(event: PointerEvent) {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (popRef.current?.contains(target)) return
      // 点卡片本身交给卡片的 toggle 处理，避免「关掉又立刻打开」
      if (target.closest('[data-resource-card]')) return
      onClose()
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [onClose])

  const below = anchor.bottom + 8 + POP_MIN_HEIGHT < window.innerHeight
  const top = below ? anchor.bottom + 8 : Math.max(8, anchor.top - 8 - POP_MIN_HEIGHT)
  const left = Math.max(8, Math.min(window.innerWidth - POP_WIDTH - 8, anchor.left))

  const processRows = usage?.processes ?? []
  const renderRows = processRows.filter((item) => item.kind === 'render' || item.kind === 'gpu')
  const heapRows = processRows.filter((item) => item.kind === 'heap')
  const coreMb = usage
    ? heapRows.length > 0
      ? heapRows.reduce((sum, item) => sum + item.mb, 0)
      : usage.appMb
    : 0
  const domNodes = document.querySelectorAll('*').length
  const iframes = document.querySelectorAll('iframe').length
  const charts = document.querySelectorAll('div[_echarts_instance_]').length

  return (
    <div
      className="lb-resource-pop"
      ref={popRef}
      style={{ top, left, width: POP_WIDTH }}
      role="dialog"
      aria-label="资源占用详情"
    >
      <div className="lb-resource-pop-head">
        <strong>资源占用</strong>
        <button
          className={`lb-resource-broom${trimming ? ' lb-resource-broom-busy' : ''}`}
          onClick={onTrim}
          disabled={trimming}
          title={usage?.platform === 'web' ? '浏览器调试模式不支持清理' : '回收工作集'}
          aria-label="清理"
        >
          <Icon name="broom" size={16} />
        </button>
      </div>

      {result && (
        <div className={`lb-resource-result${result.supported ? '' : ' lb-resource-result-muted'}`}>
          {result.supported ? `已回收 ${mbText(result.freedMb)}` : result.note ?? '当前平台不支持清理'}
        </div>
      )}

      <ResourceGroup title="网页">
        {usage?.platform === 'desktop' ? (
          renderRows.length > 0 ? (
            renderRows.map((row) => (
              <ResourceRow key={`${row.label}-${row.pid}`} label={row.label} value={mbText(row.mb)} />
            ))
          ) : (
            <ResourceRow label="WebView 进程" value="未检测到" />
          )
        ) : (
          <ResourceRow label="WebView" value={usage ? mbText(usage.totalMb) : '—'} />
        )}
        <ResourceRow label="JS 堆" value={usage?.heapUsedMb != null ? mbText(usage.heapUsedMb) : '不可用'} />
        <ResourceRow label="DOM 节点" value={String(domNodes)} />
        <ResourceRow label="iframe" value={String(iframes)} />
      </ResourceGroup>

      <ResourceGroup title="组件">
        <ResourceRow label="图表实例" value={String(charts)} />
        <ResourceRow label="iframe 容器" value={String(iframes)} />
        <div className="lb-resource-hint">组件级字节数由浏览器托管，这里只给数量</div>
      </ResourceGroup>

      <ResourceGroup title="核心">
        {heapRows.length > 0 ? (
          heapRows.map((row) => <ResourceRow key={row.label} label={row.label} value={mbText(row.mb)} />)
        ) : (
          <ResourceRow
            label={usage?.platform === 'android' ? 'Android 进程' : 'Rust 核心（含在主进程内）'}
            value={usage ? mbText(coreMb) : '—'}
          />
        )}
        <ResourceRow label="线程" value={usage?.threads != null ? String(usage.threads) : '不可用'} />
      </ResourceGroup>

      <div className="lb-resource-hint">
        {usage?.platform === 'desktop'
          ? '口径：私有工作集（不含共享页），含 WebView2 子进程'
          : '口径：Android PSS'}
      </div>
    </div>
  )
}

function ResourceGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="lb-resource-group">
      <div className="lb-resource-group-title">{title}</div>
      {children}
    </div>
  )
}

function ResourceRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="lb-resource-row">
      <span>{label}</span>
      <span>{value}</span>
    </div>
  )
}
