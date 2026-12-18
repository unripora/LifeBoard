import { useEffect, useState } from 'react'
import type { MetricItemDto } from '../../bridge/types'
import { Card } from '../../components/Card'
import { CollapsibleCard } from '../../components/CollapsibleCard'
import { useMetrics } from '../../store/metrics'

/**
 * 数据指标卡片组（原「数据指标」页签，现已并入规则页）。
 *
 * 每个分组是一张可折叠卡片，默认收拢；展开后才列出当天读数。
 * 分组与「添加指标卡」共用同一份候选，前端不再自行过滤或排序。
 */
export function MetricsCards() {
  const data = useMetrics((s) => s.data)
  const ready = useMetrics((s) => s.ready)
  const error = useMetrics((s) => s.error)
  const load = useMetrics((s) => s.load)
  const refresh = useMetrics((s) => s.refresh)
  const create = useMetrics((s) => s.create)

  const [creating, setCreating] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    void load()
  }, [load])

  if (error) return <div className="lb-form-error">加载失败：{error}</div>
  if (!ready || !data) return <div className="lb-card-muted">正在读取指标…</div>

  return (
    <div className="lb-stack">
      <Card>
        <div className="lb-windowrow">
          <div>
            <strong>{data.summary}</strong>
            <div className="lb-card-muted">读数日期 {data.today}</div>
          </div>
          <div className="lb-row">
            <button className="lb-btn" onClick={() => setCreating(true)}>
              新建指标
            </button>
            <button className="lb-btn lb-btn-ghost" onClick={() => void refresh()}>
              刷新
            </button>
          </div>
        </div>
      </Card>

      {data.groups.length === 0 ? (
        <Card>
          <div className="lb-card-muted">还没有可用的数据指标</div>
        </Card>
      ) : (
        data.groups.map((group) => (
          <CollapsibleCard
            key={group.name}
            title={`${group.name}（${group.items.length} 项）`}
            hint={`展开查看「${group.name}」各指标的当天读数。`}
            defaultOpen={false}
          >
            {group.items.map((item) => (
              <MetricRow key={`${item.sourceKey}:${item.metricKey ?? ''}`} item={item} />
            ))}
          </CollapsibleCard>
        ))
      )}

      {creating && (
        <NewMetricDialog
          error={formError}
          onClose={() => {
            setCreating(false)
            setFormError(null)
          }}
          onCreate={async (name, bucket) => {
            setFormError(null)
            try {
              const ok = await create(name, bucket)
              if (!ok) {
                setFormError('创建失败：指标名不能为空')
                return
              }
              setCreating(false)
            } catch (e) {
              setFormError(e instanceof Error ? e.message : String(e))
            }
          }}
        />
      )}
    </div>
  )
}

function MetricRow({ item }: { item: MetricItemDto }) {
  return (
    <div className="lb-windowrow lb-metric-row">
      <div className="lb-row">
        <span
          className={
            item.hasData ? 'lb-metric-dot lb-metric-dot-on' : 'lb-metric-dot'
          }
        />
        <div>
          <div>{item.displayName}</div>
          <div className="lb-card-muted">
            {item.metricLabel}
            {item.unit ? ` · ${item.unit}` : ''}
          </div>
        </div>
      </div>
      <span className={item.hasData ? 'lb-text-strong' : 'lb-card-muted'}>
        {item.valueText}
      </span>
    </div>
  )
}

function NewMetricDialog({
  error,
  onClose,
  onCreate,
}: {
  error: string | null
  onClose: () => void
  onCreate: (name: string, bucket: string) => void
}) {
  const [name, setName] = useState('')
  const [bucket, setBucket] = useState<'COUNT' | 'FLAG'>('COUNT')

  return (
    <div className="lb-modal" role="dialog" aria-modal="true" aria-label="新建指标" onClick={onClose}>
      <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
        <div className="lb-modal-head">
          <strong>新建自定义指标</strong>
          <button className="lb-btn lb-btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>

        {error && <div className="lb-form-error">{error}</div>}

        <div className="lb-taskform">
          <label className="lb-taskform-pair">
            <span>指标名称</span>
            <input
              className="lb-input"
              value={name}
              placeholder="例如：每日背单词"
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <div className="lb-chiprow">
            {(
              [
                { value: 'COUNT', label: '按次数累加' },
                { value: 'FLAG', label: '每天一次' },
              ] as const
            ).map((option) => (
              <button
                key={option.value}
                type="button"
                className={`lb-chip${bucket === option.value ? ' lb-chip-active' : ''}`}
                onClick={() => setBucket(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>

          <div className="lb-card-muted">
            自定义指标不会自动采集，数值由规则命中后累加，或手动记录。
          </div>
        </div>

        <div className="lb-modal-actions">
          <button className="lb-btn lb-btn-ghost" onClick={onClose}>
            取消
          </button>
          <button
            className="lb-btn"
            disabled={name.trim().length === 0}
            onClick={() => onCreate(name.trim(), bucket)}
          >
            创建
          </button>
        </div>
      </div>
    </div>
  )
}
