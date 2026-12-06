import { useEffect, useState } from 'react'
import { bridge } from '../../bridge'
import type { MetricSourceDto } from '../../bridge/types'

/**
 * 指标卡换源弹窗（S2）。
 *
 * 与「添加卡片」共用 `panel.metric.sources`，但落点不同：这里改的是已存在的卡，
 * 保留它在页签里的位置。已被本页签其他指标卡占用的绑定会禁用，
 * 与 Compose 版一致——否则会出现两张显示同一个数字的卡。
 */
export function RebindMetricDialog({
  disabled,
  onPick,
  onClose,
}: {
  /** `${sourceKey}:${instanceId}:${metricKey ?? ''}` 形式的已占用绑定 */
  disabled: Set<string>
  onPick: (sourceKey: string, metricKey: string | null, instanceId: string) => void
  onClose: () => void
}) {
  const [sources, setSources] = useState<MetricSourceDto[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void bridge
      .call('panel.metric.sources', undefined)
      .then((list) => {
        if (!cancelled) setSources(list)
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="lb-modal" role="dialog" aria-modal="true" aria-label="切换数据源" onClick={onClose}>
      <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
        <div className="lb-modal-head">
          <strong>切换数据源</strong>
          <button className="lb-btn lb-btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>

        {error && <div className="lb-form-error">{error}</div>}
        {!error && sources === null && <div className="lb-modal-hint">正在读取可选指标…</div>}
        {!error && sources !== null && sources.length === 0 && (
          <div className="lb-modal-hint">当前没有可用的数据源</div>
        )}

        {!error && sources !== null && (
          <div className="lb-sources">
            {sources.map((group) => (
              <div className="lb-source-group" key={`${group.sourceKey}@${group.instanceId}`}>
                <div className="lb-source-group-name">
                  <span>{group.displayName}</span>
                  <span className="lb-pill">{group.groupName}</span>
                </div>
                {group.metrics.map((option) => {
                  const key = `${option.sourceKey}:${option.instanceId}:${option.metricKey ?? ''}`
                  const taken = disabled.has(key)
                  return (
                    <button
                      key={key}
                      className="lb-btn lb-metricoption"
                      disabled={taken}
                      title={taken ? '本页签已有卡片使用这个指标' : undefined}
                      onClick={() => onPick(option.sourceKey, option.metricKey, option.instanceId)}
                    >
                      {option.label}
                      {option.unit ? `（${option.unit}）` : ''}
                      {taken ? ' · 已添加' : ''}
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
