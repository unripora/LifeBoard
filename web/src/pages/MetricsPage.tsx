import { useEffect, useState } from 'react'
import { Card, PageTitle } from '../components/Card'
import { useMetrics } from '../store/metrics'

/**
 * 指标页（S5）。
 *
 * 结构对照 `MetricsScreen`：三组（原生 / 自定义 / 插件）可折叠，展开即出当天读数。
 * 分组与「添加指标卡」共用同一份候选，前端不再自行过滤或排序。
 */
export function MetricsPage() {
  const data = useMetrics((s) => s.data)
  const ready = useMetrics((s) => s.ready)
  const error = useMetrics((s) => s.error)
  const load = useMetrics((s) => s.load)
  const refresh = useMetrics((s) => s.refresh)
  const create = useMetrics((s) => s.create)

  // 默认全展开：记「被折叠的」，新出现的组自然也是展开的
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [creating, setCreating] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    void load()
  }, [load])

  if (error) return <div className="lb-form-error">加载失败：{error}</div>

  function toggle(name: string) {
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  return (
    <div>
      <PageTitle>数据指标</PageTitle>

      {!ready || !data ? (
        <div className="lb-card-muted">正在读取指标…</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Card>
            <div className="lb-windowrow">
              <div>
                <strong>{data.summary}</strong>
                <div className="lb-card-muted">读数日期 {data.today}</div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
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
            <Card>
              {data.groups.map((group) => {
                const expanded = !collapsed.has(group.name)
                return (
                  <div key={group.name} style={{ marginBottom: 8 }}>
                    <button
                      type="button"
                      className="lb-windowrow"
                      style={{
                        width: '100%',
                        background: 'transparent',
                        border: 'none',
                        color: 'inherit',
                        font: 'inherit',
                        cursor: 'pointer',
                        padding: '8px 0',
                      }}
                      onClick={() => toggle(group.name)}
                    >
                      <strong>
                        {expanded ? '▾' : '▸'} {group.name}
                      </strong>
                      <span className="lb-card-muted">{group.items.length} 项</span>
                    </button>

                    {expanded &&
                      group.items.map((item) => (
                        <div
                          key={`${item.sourceKey}:${item.metricKey ?? ''}`}
                          className="lb-windowrow"
                          style={{ padding: '6px 0 6px 20px' }}
                        >
                          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                            <span
                              style={{
                                width: 6,
                                height: 6,
                                borderRadius: 3,
                                background: item.hasData
                                  ? 'var(--primary)'
                                  : 'var(--outline-variant)',
                              }}
                            />
                            <div>
                              <div>{item.displayName}</div>
                              <div className="lb-card-muted">
                                {item.metricLabel}
                                {item.unit ? ` · ${item.unit}` : ''}
                              </div>
                            </div>
                          </div>
                          <span
                            style={{ fontWeight: item.hasData ? 600 : 400 }}
                            className={item.hasData ? undefined : 'lb-card-muted'}
                          >
                            {item.valueText}
                          </span>
                        </div>
                      ))}
                  </div>
                )
              })}
            </Card>
          )}
        </div>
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
