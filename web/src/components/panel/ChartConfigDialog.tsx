import { useEffect, useMemo, useState } from 'react'
import { bridge } from '../../bridge'
import type { ChartSourceDto } from '../../bridge/types'

/** 写进配置的一条序列，键名与 Kotlin `ChartSeriesConfig` 对齐 */
interface ConfigSeries {
  source: string
  metric: string
  label: string
  unit: string
  axis: 'LEFT' | 'RIGHT'
  taskId?: number
}

interface ChartForm {
  title: string
  type: string
  timeWindow: number
  showLegend: boolean
  density: 'COMFORTABLE' | 'COMPACT'
  topN: number
  categorySource: string
  series: ConfigSeries[]
}

const TYPE_OPTIONS: { value: string; label: string }[] = [
  { value: 'LINE', label: '折线' },
  { value: 'COLUMN', label: '柱状' },
  { value: 'AREA', label: '面积' },
  { value: 'SCATTER', label: '散点' },
  { value: 'PIE', label: '饼图' },
  { value: 'RING', label: '环形进度' },
  { value: 'HEATMAP', label: '热力图' },
]

const TIME_WINDOWS = [7, 30, 90]
const TOP_N_CHOICES = [3, 5, 7, 10]

const DEFAULT_FORM: ChartForm = {
  title: '',
  type: 'LINE',
  timeWindow: 30,
  showLegend: true,
  density: 'COMFORTABLE',
  topN: 5,
  categorySource: 'app_usage',
  series: [],
}

/** 图表配置已知键；其余键（如 colSpan）在保存时原样保留 */
const KNOWN_KEYS = new Set([
  'v',
  'type',
  'timeWindow',
  'showLegend',
  'title',
  'density',
  'series',
  'categorySource',
  'topN',
])

/**
 * 取出配置里本弹窗不认识的字段。
 *
 * 卡片宽度（colSpan）与图表规格同存在 configJson 里，若这里重建 JSON 时不带着它，
 * 用户改一次图表配置，拖出来的宽度就被抹平了。
 */
function parseExtras(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const extras: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!KNOWN_KEYS.has(key)) extras[key] = value
    }
    return extras
  } catch {
    return {}
  }
}

function parseInitial(raw: string | null | undefined): ChartForm {
  if (!raw) return DEFAULT_FORM
  try {
    const parsed = JSON.parse(raw) as Partial<ChartForm> & { series?: ConfigSeries[] }
    if (!parsed || typeof parsed !== 'object') return DEFAULT_FORM
    return {
      ...DEFAULT_FORM,
      ...parsed,
      series: Array.isArray(parsed.series)
        ? parsed.series.map((item) => ({
            source: item.source,
            metric: item.metric,
            label: item.label,
            unit: item.unit ?? '',
            axis: item.axis === 'RIGHT' ? 'RIGHT' : 'LEFT',
            taskId: item.taskId,
          }))
        : [],
    }
  } catch {
    return DEFAULT_FORM
  }
}

/** 保存前的校验，文案与 Compose 的 `validateChartConfig` 同义 */
function validate(form: ChartForm): string | null {
  if (form.type === 'PIE') {
    return form.categorySource ? null : '分类数据源不可用'
  }
  if (form.series.length === 0) return '请至少选择一个指标'
  if (form.series.some((item) => !item.source || !item.metric)) {
    return '所选指标缺少必要信息，请重新选择'
  }
  if ((form.type === 'RING' || form.type === 'HEATMAP') && form.series.length > 1) {
    return '这个图表类型只能显示一个指标'
  }
  for (const axis of ['LEFT', 'RIGHT'] as const) {
    const units = new Set(
      form.series.filter((item) => item.axis === axis && item.unit).map((item) => item.unit),
    )
    if (units.size > 1) {
      const name = axis === 'LEFT' ? '左轴' : '右轴'
      return `${name}上混了「${[...units].join('」和「')}」，刻度只能按一种单位画。请把它们分到左右两根轴上`
    }
  }
  return null
}

/**
 * 图表配置弹窗（M5b-D）。
 *
 * 输出的是 `ChartConfigCodec` 的 JSON（键名与 Kotlin 一致），调用方只负责落库：
 * 新增卡片走 `panel.card.add` 的 `configJson`，编辑已有卡片走 `panel.card.config`。
 *
 * 数据源清单来自 `panel.chart.sources`：每个可选项自带落库需要的 `sourceKey`、
 * `metricKey` 与 `taskId`（任务类内置序列），前端不自己拼键、也不猜哪些序列必须选任务。
 */
export function ChartConfigDialog({
  initial,
  onCancel,
  onConfirm,
}: {
  initial?: string | null
  onCancel: () => void
  onConfirm: (configJson: string) => void
}) {
  const [form, setForm] = useState<ChartForm>(() => parseInitial(initial))
  const extras = useMemo(() => parseExtras(initial), [initial])
  const [sources, setSources] = useState<ChartSourceDto[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    bridge
      .call('panel.chart.sources', undefined)
      .then((list) => {
        if (alive) setSources(list)
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      alive = false
    }
  }, [])

  const groups = useMemo(() => {
    const map = new Map<string, ChartSourceDto[]>()
    ;(sources ?? []).forEach((item) => {
      const list = map.get(item.displayName) ?? []
      list.push(item)
      map.set(item.displayName, list)
    })
    return [...map.entries()]
  }, [sources])

  const singleSeriesOnly = form.type === 'RING' || form.type === 'HEATMAP'
  const usesCategory = form.type === 'PIE'
  const validationError = sources == null ? '正在读取数据源' : validate(form)

  function patch(part: Partial<ChartForm>) {
    setForm((current) => ({ ...current, ...part }))
  }

  function setType(type: string) {
    setForm((current) => ({
      ...current,
      type,
      series:
        type === 'RING' || type === 'HEATMAP' ? current.series.slice(0, 1) : current.series,
    }))
  }

  function addSeries(source: ChartSourceDto) {
    setForm((current) => {
      if (singleSeriesOnly && current.series.length >= 1) return current
      const taken = current.series.some(
        (item) =>
          item.source === source.sourceKey &&
          item.metric === source.metricKey &&
          (item.taskId ?? null) === (source.taskId ?? null),
      )
      if (taken) return current
      return {
        ...current,
        series: [
          ...current.series,
          {
            source: source.sourceKey,
            metric: source.metricKey,
            label: source.label,
            unit: source.unit,
            // 新序列跟随第一条的轴：直接放到右轴会让同单位的第二条线跳到另一根刻度
            axis: current.series[0]?.axis ?? 'LEFT',
            taskId: source.taskId ?? undefined,
          },
        ],
      }
    })
  }

  function save() {
    if (validationError) return
    const config = {
      // 先铺开不认识的字段（colSpan 等），保住卡片宽度
      ...extras,
      v: 3,
      type: form.type,
      timeWindow: form.timeWindow,
      showLegend: form.showLegend,
      // 空标题不写：与 Kotlin 编码一致，留空表示「用类型名」
      ...(form.title.trim() ? { title: form.title.trim() } : {}),
      density: form.density,
      series: usesCategory ? [] : form.series,
      ...(usesCategory ? { categorySource: form.categorySource, topN: form.topN } : {}),
    }
    onConfirm(JSON.stringify(config))
  }

  return (
    <div className="lb-modal" role="dialog" aria-modal="true" aria-label="配置图表" onClick={onCancel}>
      <div className="lb-modal-card lb-chart-config" onClick={(event) => event.stopPropagation()}>
        <div className="lb-modal-head">
          <strong>{initial ? '编辑图表' : '添加图表'}</strong>
          <button className="lb-btn" onClick={onCancel}>
            关闭
          </button>
        </div>

        <div className="lb-taskform">
          <label className="lb-taskform-field">
            <span className="lb-taskform-label">图表名称（留空显示类型名）</span>
            <input
              className="lb-input"
              value={form.title}
              maxLength={24}
              placeholder="例如：这周步数"
              onChange={(event) => patch({ title: event.target.value })}
            />
          </label>

          <div className="lb-taskform-field">
            <span className="lb-taskform-label">图表类型</span>
            <div className="lb-chiprow">
              {TYPE_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  className={`lb-btn lb-btn-mini${form.type === option.value ? ' lb-addoption-active' : ''}`}
                  onClick={() => setType(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          {usesCategory ? (
            <>
              <div className="lb-card-muted">应用使用时长（按应用汇总，尾部合并为「其他」）</div>
              <div className="lb-taskform-field">
                <span className="lb-taskform-label">显示项数</span>
                <div className="lb-chiprow">
                  {TOP_N_CHOICES.map((value) => (
                    <button
                      key={value}
                      className={`lb-btn lb-btn-mini${form.topN === value ? ' lb-addoption-active' : ''}`}
                      onClick={() => patch({ topN: value })}
                    >
                      前 {value} 项
                    </button>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <div className="lb-taskform-field">
              <span className="lb-taskform-label">数据</span>
              {form.series.length === 0 ? (
                <div className="lb-card-muted">还没有选择指标</div>
              ) : (
                <div className="lb-sources">
                  {form.series.map((item, index) => (
                    <div className="lb-chart-series" key={`${item.source}:${item.metric}:${item.taskId ?? ''}`}>
                      <select
                        className="lb-input"
                        value={item.axis}
                        onChange={(event) =>
                          setForm((current) => ({
                            ...current,
                            series: current.series.map((series, i) =>
                              i === index
                                ? { ...series, axis: event.target.value === 'RIGHT' ? 'RIGHT' : 'LEFT' }
                                : series,
                            ),
                          }))
                        }
                      >
                        <option value="LEFT">左轴</option>
                        <option value="RIGHT">右轴</option>
                      </select>
                      <input
                        className="lb-input"
                        value={item.label}
                        maxLength={20}
                        onChange={(event) =>
                          setForm((current) => ({
                            ...current,
                            series: current.series.map((series, i) =>
                              i === index ? { ...series, label: event.target.value } : series,
                            ),
                          }))
                        }
                      />
                      <span className="lb-card-muted">{item.unit}</span>
                      <button
                        className="lb-btn lb-btn-mini"
                        onClick={() =>
                          setForm((current) => ({
                            ...current,
                            series: current.series.filter((_, i) => i !== index),
                          }))
                        }
                      >
                        移除
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <select
                className="lb-input"
                value=""
                disabled={sources == null || (singleSeriesOnly && form.series.length >= 1)}
                onChange={(event) => {
                  const picked = (sources ?? []).find(
                    (item) =>
                      `${item.sourceKey}|${item.metricKey}|${item.taskId ?? ''}` === event.target.value,
                  )
                  if (picked) addSeries(picked)
                }}
              >
                <option value="">{form.series.length === 0 ? '选择指标…' : '再添加一个指标…'}</option>
                {groups.map(([group, items]) => (
                  <optgroup key={group} label={group}>
                    {items.map((item) => (
                      <option
                        key={`${item.sourceKey}|${item.metricKey}|${item.taskId ?? ''}`}
                        value={`${item.sourceKey}|${item.metricKey}|${item.taskId ?? ''}`}
                      >
                        {item.label}
                        {item.unit ? `（${item.unit}）` : ''}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
              {singleSeriesOnly && form.series.length >= 1 && (
                <div className="lb-modal-hint">这个图表类型只能显示一个指标</div>
              )}
            </div>
          )}

          <div className="lb-taskform-field">
            <span className="lb-taskform-label">卡片样式</span>
            <div className="lb-chiprow">
              {(['COMFORTABLE', 'COMPACT'] as const).map((value) => (
                <button
                  key={value}
                  className={`lb-btn lb-btn-mini${form.density === value ? ' lb-addoption-active' : ''}`}
                  onClick={() => patch({ density: value })}
                >
                  {value === 'COMFORTABLE' ? '大卡' : '方块'}
                </button>
              ))}
            </div>
          </div>

          <div className="lb-taskform-field">
            <span className="lb-taskform-label">时间范围</span>
            <div className="lb-chiprow">
              {TIME_WINDOWS.map((value) => (
                <button
                  key={value}
                  className={`lb-btn lb-btn-mini${form.timeWindow === value ? ' lb-addoption-active' : ''}`}
                  onClick={() => patch({ timeWindow: value })}
                >
                  {value} 天
                </button>
              ))}
            </div>
          </div>

          <label className="lb-taskform-check">
            <input
              type="checkbox"
              checked={form.showLegend}
              onChange={(event) => patch({ showLegend: event.target.checked })}
            />
            显示图例
          </label>

          {error && <div className="lb-form-error">{error}</div>}
        </div>

        <div className="lb-modal-actions">
          <button className="lb-btn" onClick={onCancel}>
            取消
          </button>
          <button
            className="lb-btn lb-btn-primary"
            disabled={validationError != null}
            onClick={save}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  )
}
