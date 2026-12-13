import { useEffect, useState } from 'react'
import { bridge } from '../../bridge'
import type { MetricSourceDto, PanelCardDto, PluginWidgetDto } from '../../bridge/types'
import { usePanels } from '../../store/panels'
import { useWidgets } from '../../store/widgets'
import { ChartConfigDialog } from './ChartConfigDialog'
import { CARD_LABELS } from './PanelCards'

/** 内置可选卡片。指标卡之外的四种读固定位置的数据，一个页签只能放一张 */
const OPTIONS: { type: string; hint?: string }[] = [
  { type: 'SCORE' },
  { type: 'TODO' },
  { type: 'WEEK' },
  { type: 'SOURCE_HEALTH' },
  { type: 'METRIC', hint: '需要选择数据源与指标' },
  { type: 'CHART', hint: '需要先完成配置' },
  { type: 'RESOURCE', hint: '实时内存占用与清理' },
  { type: 'PLUGIN_WIDGET', hint: '从插件声明的卡片里选' },
]

/** 可在同一页签放多张的类型 */
const REPEATABLE = new Set(['METRIC', 'CHART', 'PLUGIN_WIDGET'])

interface ChosenMetric {
  sourceKey: string
  metricKey: string | null
  instanceId: string
}

interface ChosenWidget {
  pluginId: string
  widgetId: string
  instanceId: string
  title: string
  size: string
}

/**
 * 添加卡片弹窗（M5b-B）。
 *
 * 内置四类直接选；指标卡还要在分组清单里挑一条具体指标——
 * 每个选项自带落库用的 `sourceKey`（插件源的不同指标对应不同的键），
 * 前端不自己拼 `PLUGIN_{id}:{metric}`，避免与宿主规则漂移。
 *
 * 图表卡与插件卡片先显示为禁用项，随 D/E 阶段接入。
 */
export function AddCardDialog({
  tabId,
  cards,
  onClose,
}: {
  tabId: string
  cards: PanelCardDto[]
  onClose: () => void
}) {
  const addCard = usePanels((s) => s.addCard)
  const widgetList = useWidgets((s) => s.list)
  const widgetListError = useWidgets((s) => s.listError)
  const loadWidgetList = useWidgets((s) => s.loadList)
  const [type, setType] = useState('')
  const [sources, setSources] = useState<MetricSourceDto[] | null>(null)
  const [chosen, setChosen] = useState<ChosenMetric | null>(null)
  const [chosenWidget, setChosenWidget] = useState<ChosenWidget | null>(null)
  const [chartConfig, setChartConfig] = useState<string | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    bridge
      .call('panel.metric.sources', undefined)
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

  // 插件清单要实际调各插件的 detailUi，等用户选中插件卡片再读会多一次空白等待，
  // 这里在弹窗打开时并行取一次。
  // 每次都重取：插件可能在本次运行期间才装好/启用，启动时那次超时留下的空列表
  // 不能一直当成结论，否则用户会一直看到「没有插件声明可添加到页签的卡片」。
  useEffect(() => {
    void loadWidgetList()
  }, [loadWidgetList])

  const existingTypes = new Set(cards.map((card) => card.type))
  const canAdd =
    type !== '' &&
    (type !== 'METRIC' || chosen != null) &&
    (type !== 'CHART' || chartConfig != null) &&
    (type !== 'PLUGIN_WIDGET' || chosenWidget != null) &&
    !busy

  async function handleAdd() {
    if (!canAdd) return
    setBusy(true)
    setError(null)
    try {
      const result = await addCard({
        tabId,
        type,
        sourceKey: chosen?.sourceKey,
        metricKey: chosen?.metricKey ?? undefined,
        instanceId: chosen?.instanceId,
        configJson:
          type === 'PLUGIN_WIDGET' && chosenWidget
            ? JSON.stringify({
                pluginId: chosenWidget.pluginId,
                instanceId: chosenWidget.instanceId,
                widgetId: chosenWidget.widgetId,
                size: chosenWidget.size === 'LARGE' ? 'large' : 'small',
              })
            : chartConfig ?? undefined,
      })
      if (!result.ok) {
        setError(result.message ?? '添加失败')
        return
      }
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="lb-modal" role="dialog" aria-modal="true" aria-label="添加卡片" onClick={onClose}>
      <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
        <div className="lb-modal-head">
          <strong>添加卡片</strong>
          <button className="lb-btn" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="lb-addlist">
          {OPTIONS.map((option) => {
            const duplicated =
              !REPEATABLE.has(option.type) && existingTypes.has(option.type)
            return (
              <button
                key={option.type}
                className={`lb-btn lb-addoption${type === option.type ? ' lb-addoption-active' : ''}`}
                disabled={duplicated || busy}
                onClick={() => {
                  setType(option.type)
                  setChosen(null)
                  setChosenWidget(null)
                  // 图表卡必须先有配置才算「选好了」，直接打开配置弹窗
                  if (option.type === 'CHART') setConfigOpen(true)
                }}
              >
                <span>{CARD_LABELS[option.type] ?? option.type}</span>
                {duplicated && <span className="lb-modal-hint">已在该页签</span>}
              </button>
            )
          })}
        </div>

        {type === 'METRIC' && (
          <div className="lb-sources">
            {sources === null ? (
              <div className="lb-modal-hint">正在读取可选指标…</div>
            ) : sources.length === 0 ? (
              <div className="lb-modal-hint">当前没有可用的数据源</div>
            ) : (
              sources.map((group) => (
                <div className="lb-source-group" key={`${group.sourceKey}@${group.instanceId}`}>
                  <div className="lb-source-group-name">
                    <span>{group.displayName}</span>
                    <span className="lb-pill">{group.groupName}</span>
                  </div>
                  {group.metrics.map((option) => {
                    const active =
                      chosen?.sourceKey === option.sourceKey &&
                      chosen?.instanceId === option.instanceId &&
                      (chosen?.metricKey ?? null) === (option.metricKey ?? null)
                    return (
                      <button
                        key={`${option.sourceKey}:${option.instanceId}:${option.metricKey ?? ''}`}
                        className={`lb-btn lb-metricoption${active ? ' lb-addoption-active' : ''}`}
                        disabled={busy}
                        onClick={() =>
                          setChosen({
                            sourceKey: option.sourceKey,
                            metricKey: option.metricKey,
                            instanceId: option.instanceId,
                          })
                        }
                      >
                        {option.label}
                        {option.unit ? `（${option.unit}）` : ''}
                      </button>
                    )
                  })}
                </div>
              ))
            )}
          </div>
        )}

        {type === 'CHART' && (
          <div className="lb-sources">
            <div className="lb-modal-hint">
              {chartConfig
                ? '图表配置已就绪，可以添加。'
                : '图表卡需要先设置图表类型与数据。'}
            </div>
            <button className="lb-btn" disabled={busy} onClick={() => setConfigOpen(true)}>
              {chartConfig ? '重新配置' : '配置图表'}
            </button>
          </div>
        )}

        {type === 'PLUGIN_WIDGET' && (
          <div className="lb-sources">
            {widgetListError ? (
              <div className="lb-modal-hint">读取插件卡片失败：{widgetListError}</div>
            ) : widgetList === null ? (
              <div className="lb-modal-hint">正在读取插件卡片…</div>
            ) : widgetList.length === 0 ? (
              <div className="lb-modal-hint">当前没有插件声明可添加到页签的卡片</div>
            ) : (
              groupWidgets(widgetList).map((group) => (
                <div className="lb-source-group" key={group.key}>
                  <div className="lb-source-group-name">
                    <span>{group.title}</span>
                  </div>
                  {group.widgets.map((widget) => {
                    const active =
                      chosenWidget?.pluginId === widget.pluginId &&
                      chosenWidget.instanceId === widget.instanceId &&
                      chosenWidget.widgetId === widget.widgetId
                    return (
                      <button
                        key={`${widget.widgetId}@${widget.instanceId}`}
                        className={`lb-btn lb-metricoption${active ? ' lb-addoption-active' : ''}`}
                        disabled={busy}
                        onClick={() =>
                          setChosenWidget({
                            pluginId: widget.pluginId,
                            widgetId: widget.widgetId,
                            instanceId: widget.instanceId,
                            title: widget.title,
                            size: widget.size,
                          })
                        }
                      >
                        {widget.title}
                        <span className="lb-modal-hint">
                          {widget.size === 'LARGE' ? '大卡' : '小卡'}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ))
            )}
          </div>
        )}

        {error && <div className="lb-form-error">{error}</div>}

        <div className="lb-modal-actions">
          <button className="lb-btn" onClick={onClose}>
            取消
          </button>
          <button className="lb-btn lb-btn-primary" disabled={!canAdd} onClick={() => void handleAdd()}>
            添加
          </button>
        </div>

        {configOpen && (
          <ChartConfigDialog
            initial={chartConfig}
            onCancel={() => setConfigOpen(false)}
            onConfirm={(json) => {
              setChartConfig(json)
              setConfigOpen(false)
            }}
          />
        )}
      </div>
    </div>
  )
}

/** 按「插件 + 账号」分组：同一插件的不同账号各自列出它声明的卡片 */
function groupWidgets(list: PluginWidgetDto[]): {
  key: string
  title: string
  widgets: PluginWidgetDto[]
}[] {
  const groups = new Map<string, { key: string; title: string; widgets: PluginWidgetDto[] }>()
  for (const widget of list) {
    const key = `${widget.pluginId}@${widget.instanceId}`
    const title = widget.instanceLabel
      ? `${widget.pluginName} · ${widget.instanceLabel}`
      : widget.pluginName
    const existing = groups.get(key)
    if (existing) {
      existing.widgets.push(widget)
    } else {
      groups.set(key, { key, title, widgets: [widget] })
    }
  }
  return Array.from(groups.values())
}
