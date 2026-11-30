import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom'
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import { SortableContext, rectSortingStrategy, useSortable } from '@dnd-kit/sortable'
import type {
  ChartCardDataDto,
  PanelCardDto,
  PanelOverviewDto,
  PanelTabDto,
} from '../bridge/types'
import { Card, PageTitle } from '../components/Card'
import { bridge } from '../bridge'
import { AddCardDialog } from '../components/panel/AddCardDialog'
import { CardEditBar } from '../components/panel/CardEditBar'
import { ChartCard } from '../components/panel/ChartCard'
import { ChartConfigDialog } from '../components/panel/ChartConfigDialog'
import { RebindMetricDialog } from '../components/panel/RebindMetricDialog'
import {
  MetricCard,
  ScoreCard,
  SourceHealthCard,
  TodoCard,
  WeekCard,
  type TodoActions,
} from '../components/panel/PanelCards'
import { WidgetCard } from '../plugin-node/NodeView'
import { useCharts } from '../store/charts'
import { enabledTabs, tabPath, usePanels } from '../store/panels'
import { useTasks } from '../store/tasks'

/**
 * 面板容器（M4 + M5b）。
 *
 * `#/panel/:tabId` 决定画哪个页签：
 * - 面板页签与用户自建页签 → 卡片网格（B 阶段起可编辑、拖拽、增删）
 * - 规则 / 趋势 / 指标 / 提醒 / 通知源 / 自检 → 该页还没 Web 化，画占位说明
 * - 插件 / 设置 → 重定向到各自的独立路由
 *
 * 读数与布局分两次取：布局走 `panel.list`（壳与页面共用），读数走 `panel.overview`
 * （按当前页签）。所有写操作落库后由 store 重新拉这两份数据，组件不维护本地副本。
 */
export function PanelPage() {
  const { tabId } = useParams<{ tabId: string }>()
  const data = usePanels((s) => s.data)
  const ready = usePanels((s) => s.ready)
  const error = usePanels((s) => s.error)
  const load = usePanels((s) => s.load)
  const overview = usePanels((s) => s.overview)
  const overviewTabId = usePanels((s) => s.overviewTabId)
  const overviewError = usePanels((s) => s.overviewError)
  const loadOverview = usePanels((s) => s.loadOverview)
  const restoreTabs = usePanels((s) => s.restoreTabs)
  const navigate = useNavigate()

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (tabId) void loadOverview(tabId)
  }, [tabId, loadOverview])

  if (error) return <ErrorText message={error} />
  if (!ready || !data) return <Muted>正在读取面板…</Muted>

  const tabs = enabledTabs(data)
  if (tabs.length === 0) {
    return (
      <EmptyTabs
        onRestore={() => {
          void restoreTabs().then((ok) => {
            if (ok) navigate('/panel')
          })
        }}
      />
    )
  }

  // `#/panel` 没带页签：落到第一个可见页签，地址栏同步成具体页签
  if (!tabId) return <Navigate to={tabPath(tabs[0])} replace />

  // 页签还在、只是被隐藏了：切回第一个可见页签，而不是报「不存在」
  const stored = data.tabs.find((item) => item.tabId === tabId)
  if (stored && !stored.enabled) return <Navigate to={tabPath(tabs[0])} replace />

  const tab = tabs.find((item) => item.tabId === tabId)
  if (!tab) return <UnknownTab tabId={tabId} first={tabs[0]} />

  if (tab.route === 'plugin') return <Navigate to="/plugins" replace />
  if (tab.route === 'settings') return <Navigate to="/settings" replace />
  if (tab.route === 'rules') return <Navigate to="/rules" replace />
  if (tab.route === 'trend') return <Navigate to="/trend" replace />
  if (tab.route === 'metrics') return <Navigate to="/metrics" replace />
  if (tab.route === 'remind') return <Navigate to="/remind" replace />

  const cards = (data.cardsByTab[tab.tabId] ?? []).slice().sort((a, b) => a.order - b.order)
  const pendingPage = tab.route != null && tab.route !== 'panel'
  const current = overviewTabId === tab.tabId ? overview : null
  // 跨页签移动只列卡片页签：内置整页放不下卡，用户自建页 route 为 null
  const targets = data.tabs.filter(
    (item) =>
      item.tabId !== tab.tabId &&
      ((item.isBuiltin && item.route === 'panel') || (!item.isBuiltin && item.route === null)),
  )

  return (
    <div>
      <PageTitle>{tab.name}</PageTitle>
      <Muted>{tab.isBuiltin ? `内置页签 · ${tab.route ?? '—'}` : '自建页签'}</Muted>

      {pendingPage ? (
        <PendingPageNotice tabName={tab.name} route={tab.route ?? ''} />
      ) : (
        <>
          {current && !current.available && (
            <div className="lb-form-error" style={{ marginTop: 8 }}>
              面板数据未装配（当前环境无面板后端），卡片只显示布局。
            </div>
          )}
          {overviewError && (
            <div className="lb-form-error" style={{ marginTop: 8 }}>
              读数加载失败：{overviewError}
            </div>
          )}
          <PanelGrid tab={tab} cards={cards} current={current} targets={targets} />
        </>
      )}
    </div>
  )
}

/**
 * 卡片网格与编辑态（M5b-B）。
 *
 * 单独抽出来是因为 `PanelPage` 有多条提前 return，而 dnd-kit 的
 * `useSensors` 是 Hook——不能在条件分支之后再调用。
 */
function PanelGrid({
  tab,
  cards,
  current,
  targets,
}: {
  tab: PanelTabDto
  cards: PanelCardDto[]
  current: PanelOverviewDto | null
  targets: PanelTabDto[]
}) {
  const deleteCard = usePanels((s) => s.deleteCard)
  const setCardEnabled = usePanels((s) => s.setCardEnabled)
  const moveCard = usePanels((s) => s.moveCard)
  const moveCardToTab = usePanels((s) => s.moveCardToTab)
  const updateCardConfig = usePanels((s) => s.updateCardConfig)
  const refreshOverview = usePanels((s) => s.refreshOverview)
  const chartData = useCharts((s) => s.data)
  const chartTabId = useCharts((s) => s.tabId)
  const refreshCharts = useCharts((s) => s.refresh)
  const navigate = useNavigate()
  const markDone = useTasks((s) => s.markDone)
  const setTaskEnabled = useTasks((s) => s.setEnabled)
  const removeTask = useTasks((s) => s.remove)
  const reevaluate = useTasks((s) => s.reevaluate)

  const [editing, setEditing] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingChart, setEditingChart] = useState<PanelCardDto | null>(null)
  const [rebinding, setRebinding] = useState<PanelCardDto | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const rebindCardMetric = usePanels((s) => s.rebindCardMetric)

  /** 数据源状态卡「去授权」（M9）：actionKey 原样交给宿主 */
  async function openSourceHealth(actionKey: string) {
    setError(null)
    try {
      const ok = await bridge.call('panel.sourceHealth.open', { actionKey })
      if (!ok) setError('这个数据源没有可跳转的授权页面')
    } catch {
      setError('打开系统设置失败')
    }
  }

  /** 数据源状态卡「重新检测」（M9）：强制重拉读数，后端会重新探测健康度 */
  async function refreshHealth() {
    setError(null)
    setNotice(null)
    try {
      await refreshOverview(tab.tabId)
      setNotice('已重新检测数据源状态')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  // 图表卡的身份是配置：卡片列表或某张卡的配置一变就重读本页页签的读数
  const chartSignature = cards
    .filter((card) => card.type === 'CHART')
    .map((card) => `${card.cardId}:${card.configJson ?? ''}`)
    .join('|')

  useEffect(() => {
    void refreshCharts(tab.tabId)
  }, [tab.tabId, chartSignature, refreshCharts])

  const chartsForTab = chartTabId === tab.tabId ? chartData : {}

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  )

  const all = cards.length
  const hidden = cards.filter((card) => !card.enabled).length
  const visible = editing ? cards : cards.filter((card) => card.enabled)

  async function act(action: () => Promise<boolean>, failMessage: string) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const ok = await action()
      if (!ok) setError(failMessage)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  function handleDragEnd(event: DragEndEvent) {
    if (!editing) return
    const { active, over } = event
    if (!over || active.id === over.id) return
    const from = cards.findIndex((card) => card.cardId === active.id)
    const to = cards.findIndex((card) => card.cardId === over.id)
    if (from < 0 || to < 0) return
    void act(() => moveCard(tab.tabId, String(active.id), to), '排序失败：卡片可能已被删除')
  }

  /** 图表卡改宽（U2）：colSpan 并进 configJson，沿用既有配置写入口，无需改表 */
  function handleSpanChange(card: PanelCardDto, span: number) {
    if (cardSpan(card) === span) return
    const config = { ...(cardConfigObject(card) ?? {}), colSpan: span }
    void act(
      () => updateCardConfig(tab.tabId, card.cardId, JSON.stringify(config)),
      '保存卡片宽度失败',
    )
  }

  /** 任务动作的统一兜底：忙碌时忽略，失败写进页内错误条 */
  async function taskAction(action: Promise<boolean>, failMessage: string) {
    if (busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const ok = await action
      if (!ok) setError(failMessage)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function handleMarkDone(taskId: number) {
    if (busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await markDone(taskId)
      if (!result.ok) setError(result.message ?? '打卡失败')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function handleReevaluate() {
    if (busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const count = await reevaluate()
      setNotice(`已重新判定 ${count} 个任务`)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const todoActions = {
    add: () => navigate('/task/new'),
    markDone: (taskId: number) => void handleMarkDone(taskId),
    toggle: (taskId: number, enabled: boolean) =>
      void taskAction(setTaskEnabled(taskId, enabled), '切换任务状态失败'),
    edit: (taskId: number) => navigate(`/task/${taskId}`),
    remove: (taskId: number) => void taskAction(removeTask(taskId), '删除任务失败：可能已被删除'),
  }

  return (
    <>
      <div className="lb-panel-toolbar">
        <span className="lb-card-muted">
          {all} 张卡片{hidden > 0 ? ` · ${hidden} 张已隐藏` : ''}
        </span>
        <div className="lb-panel-toolbar-actions">
          {editing && (
            <button className="lb-btn lb-btn-primary" onClick={() => setDialogOpen(true)}>
              ＋ 添加卡片
            </button>
          )}
          <button
            className="lb-btn"
            onClick={() => {
              setEditing((value) => !value)
              setError(null)
            }}
          >
            {editing ? '完成' : '编辑布局'}
          </button>
        </div>
      </div>

      {error && (
        <div className="lb-form-error" style={{ marginTop: 8 }}>
          {error}
        </div>
      )}
      {notice && (
        <div className="lb-card-muted" style={{ marginTop: 8 }}>
          {notice}
        </div>
      )}

      {all === 0 && !editing ? (
        <div style={{ marginTop: 16 }}>
          <Card>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>这个页签还没有卡片</div>
            <Muted>点「编辑布局」后添加卡片。</Muted>
          </Card>
        </div>
      ) : (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={visible.map((card) => card.cardId)} strategy={rectSortingStrategy}>
            <div className="lb-grid">
              {visible.map((card) => {
                return (
                  <SortableCard
                    key={card.cardId}
                    id={card.cardId}
                    disabled={!editing}
                    cols={cardSpan(card)}
                    resizable={card.type === 'CHART'}
                    onResize={(span) => handleSpanChange(card, span)}
                  >
                    <div className={`lb-cardslot${card.enabled ? '' : ' lb-card-hidden'}`}>
                      <PanelCard
                        card={card}
                        current={current}
                        chartData={chartsForTab[card.cardId]}
                        todoActions={todoActions}
                        onReevaluate={() => void handleReevaluate()}
                        onOpenSourceHealth={(actionKey) => void openSourceHealth(actionKey)}
                        onRefreshHealth={() => void refreshHealth()}
                        onChangeSource={(card) => setRebinding(card)}
                      />
                    </div>
                    {editing && (
                      <CardEditBar
                        card={card}
                        targets={targets}
                        busy={busy}
                        onToggleEnabled={() =>
                          void act(
                            () => setCardEnabled(card.cardId, !card.enabled),
                            '切换显示状态失败：卡片可能已被删除',
                          )
                        }
                        onDelete={() =>
                          void act(() => deleteCard(tab.tabId, card.cardId), '删除失败：卡片可能已被删除')
                        }
                        onMoveToTab={(toTabId) =>
                          void act(
                            () => moveCardToTab(card.cardId, tab.tabId, toTabId),
                            '移动失败：目标页签里已有同样的卡片',
                          )
                        }
                        onEditConfig={
                          card.type === 'CHART' ? () => setEditingChart(card) : undefined
                        }
                      />
                    )}
                  </SortableCard>
                )
              })}
              {editing && (
                <button className="lb-add-card" disabled={busy} onClick={() => setDialogOpen(true)}>
                  ＋ 添加卡片
                </button>
              )}
            </div>
          </SortableContext>
        </DndContext>
      )}

      {dialogOpen && (
        <AddCardDialog tabId={tab.tabId} cards={cards} onClose={() => setDialogOpen(false)} />
      )}

      {editingChart && (
        <ChartConfigDialog
          initial={editingChart.configJson}
          onCancel={() => setEditingChart(null)}
          onConfirm={(configJson) => {
            const card = editingChart
            setEditingChart(null)
            void act(
              () => updateCardConfig(tab.tabId, card.cardId, configJson),
              '图表配置保存失败：配置可能不完整',
            )
          }}
        />
      )}

      {rebinding && (
        <RebindMetricDialog
          disabled={occupiedBindings(cards, rebinding.cardId)}
          onPick={(sourceKey, metricKey) => {
            const card = rebinding
            void act(async () => {
              const ok = await rebindCardMetric(tab.tabId, card.cardId, sourceKey, metricKey)
              if (ok) setRebinding(null)
              return ok
            }, '换源失败：这个指标可能已被本页签的另一张卡使用')
          }}
          onClose={() => setRebinding(null)}
        />
      )}
    </>
  )
}

/** 本页签其他指标卡已占用的绑定（换源时禁用） */
function occupiedBindings(cards: PanelCardDto[], currentCardId: string): Set<string> {
  const taken = new Set<string>()
  for (const card of cards) {
    if (card.type !== 'METRIC' || card.cardId === currentCardId) continue
    if (!card.sourceKey) continue
    taken.add(`${card.sourceKey}:${card.metricKey ?? ''}`)
  }
  return taken
}

/** 可拖拽的卡片槽位。非编辑态禁用拖拽，卡片内的按钮照常可点 */
function SortableCard({
  id,
  disabled,
  cols,
  resizable,
  onResize,
  children,
}: {
  id: string
  disabled: boolean
  /** 当前跨列数（1-4），来自 configJson.colSpan 或类型默认值 */
  cols: number
  /** 是否显示右下角改宽把手（目前只给图表卡） */
  resizable: boolean
  onResize: (span: number) => void
  children: ReactNode
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  })
  const [liveSpan, setLiveSpan] = useState<number | null>(null)
  const dragRef = useRef<{
    startX: number
    base: number
    unit: number
    max: number
  } | null>(null)

  const style: CSSProperties = {
    transition,
    opacity: isDragging ? 0.6 : 1,
    cursor: disabled ? undefined : 'grab',
    position: 'relative',
  }
  if (transform) {
    style.transform = `translate3d(${transform.x}px, ${transform.y}px, 0)`
  }

  function startResize(event: ReactPointerEvent<HTMLButtonElement>) {
    if (disabled) return
    // 阻止冒泡，否则 dnd-kit 会把改宽手势当成拖拽卡片
    event.preventDefault()
    event.stopPropagation()
    const handle = event.currentTarget
    handle.setPointerCapture(event.pointerId)
    const grid = handle.closest('.lb-grid') as HTMLElement | null
    if (!grid) return
    const gap = parseFloat(getComputedStyle(grid).columnGap || '12') || 12
    const max = window.matchMedia('(max-width: 839px)').matches ? 2 : 4
    // 一列宽 = 列宽 + gap；卡片右缘越过半列就吸附到下一列
    const unit = (grid.clientWidth - gap * (max - 1)) / max + gap
    dragRef.current = { startX: event.clientX, base: Math.min(cols, max), unit, max }
  }

  function moveResize(event: ReactPointerEvent<HTMLButtonElement>) {
    const info = dragRef.current
    if (!info) return
    const next = Math.round(info.base + (event.clientX - info.startX) / info.unit)
    setLiveSpan(Math.max(1, Math.min(info.max, next)))
  }

  function endResize(event: ReactPointerEvent<HTMLButtonElement>) {
    const info = dragRef.current
    if (!info) return
    dragRef.current = null
    const handle = event.currentTarget
    if (handle.hasPointerCapture(event.pointerId)) {
      handle.releasePointerCapture(event.pointerId)
    }
    const final = liveSpan ?? cols
    setLiveSpan(null)
    if (final !== cols) onResize(final)
  }

  return (
    <div
      ref={setNodeRef}
      className={`lb-span-${liveSpan ?? cols}`}
      style={style}
      {...attributes}
      {...listeners}
    >
      {children}
      {!disabled && resizable && (
        <button
          type="button"
          className="lb-card-resize"
          title="拖动调整宽度"
          aria-label="拖动调整卡片宽度"
          onPointerDown={startResize}
          onPointerMove={moveResize}
          onPointerUp={endResize}
          onPointerCancel={endResize}
          onClick={(event) => event.stopPropagation()}
        >
          ⤡
        </button>
      )}
    </div>
  )
}

/** 按类型分发。读数同源，卡片内部自行处理「还没读完」 */
function PanelCard({
  card,
  current,
  chartData,
  todoActions,
  onReevaluate,
  onOpenSourceHealth,
  onRefreshHealth,
  onChangeSource,
}: {
  card: PanelCardDto
  current: PanelOverviewDto | null
  chartData?: ChartCardDataDto
  todoActions: TodoActions
  onReevaluate: () => void
  /** 数据源状态卡「去授权」（M9） */
  onOpenSourceHealth: (actionKey: string) => void
  /** 数据源状态卡「重新检测」（M9） */
  onRefreshHealth: () => void
  /** 指标卡换源（S2） */
  onChangeSource: (card: PanelCardDto) => void
}) {
  switch (card.type) {
    case 'SCORE':
      return <ScoreCard overview={current} onReevaluate={onReevaluate} />
    case 'TODO':
      return <TodoCard overview={current} actions={todoActions} />
    case 'WEEK':
      return <WeekCard scores={current?.weekScores ?? []} />
    case 'SOURCE_HEALTH':
      return (
        <SourceHealthCard
          entries={current?.brokenSources ?? []}
          onOpen={onOpenSourceHealth}
          onRefresh={onRefreshHealth}
        />
      )
    case 'METRIC':
      return (
        <MetricCard
          reading={current?.metrics[card.cardId]}
          onChangeSource={() => onChangeSource(card)}
        />
      )
    case 'CHART':
      return <ChartCard data={chartData} />
    case 'PLUGIN_WIDGET': {
      const config = pluginWidgetConfig(card)
      if (!config) {
        return (
          <Card>
            <div className="lb-form-error">插件卡片配置已损坏，请删掉后重新添加</div>
          </Card>
        )
      }
      return <WidgetCard pluginId={config.pluginId} widgetId={config.widgetId} />
    }
    default:
      return (
        <Card>
          <div style={{ fontWeight: 600 }}>未知卡片类型</div>
          <Muted>{card.type}</Muted>
        </Card>
      )
  }
}

/** 插件卡片的配置存在 configJson（pluginId/widgetId/size），解析失败返回 null */
function pluginWidgetConfig(
  card: PanelCardDto,
): { pluginId: string; widgetId: string; size: string } | null {
  if (!card.configJson) return null
  try {
    const parsed = JSON.parse(card.configJson) as {
      pluginId?: unknown
      widgetId?: unknown
      size?: unknown
    }
    if (typeof parsed.pluginId !== 'string' || typeof parsed.widgetId !== 'string') return null
    return {
      pluginId: parsed.pluginId,
      widgetId: parsed.widgetId,
      size: typeof parsed.size === 'string' ? parsed.size : 'small',
    }
  } catch {
    return null
  }
}

/** 解析卡片 configJson 为对象；非对象或解析失败返回 null（宽度字段就落在这里） */
function cardConfigObject(card: PanelCardDto): Record<string, unknown> | null {
  if (!card.configJson) return null
  try {
    const parsed: unknown = JSON.parse(card.configJson)
    if (typeof parsed !== 'object' || parsed === null) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * 卡片跨列数（1-4）。
 *
 * 优先读 configJson.colSpan（用户拖出来的宽度）；否则 CHART 默认 2 列，
 * 插件大卡 2 列，其余 1 列。窄屏的压缩交给 CSS，不在 JS 里判断。
 */
function cardSpan(card: PanelCardDto): number {
  const saved = cardConfigObject(card)?.colSpan
  if (typeof saved === 'number' && saved >= 1 && saved <= 4) return Math.round(saved)
  if (card.type === 'CHART') return 2
  if (card.type === 'PLUGIN_WIDGET' && pluginWidgetConfig(card)?.size === 'large') return 2
  return 1
}

/** 该页签的 Web 实现还没接上（规则 / 趋势 / 指标等） */function PendingPageNotice({ tabName, route }: { tabName: string; route: string }) {
  // 通知源与自检依赖系统的通知监听 / 无障碍，桌面与 Web 都没有这两项能力。
  // 用「当前平台无此能力」而不是「尚未接入」：后者会让用户一直等一个不会来的版本
  const platformMissing = route === 'notice' || route === 'debug'
  if (platformMissing) {
    return (
      <div style={{ marginTop: 16 }}>
        <Card>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>当前平台无此能力</div>
          <Muted>
            「{tabName}」需要系统的通知监听或无障碍能力，当前平台没有。页签仍然保留，
            换到支持的设备上可以继续使用。
          </Muted>
        </Card>
      </div>
    )
  }
  return (
    <div style={{ marginTop: 16 }}>
      <Card>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>「{tabName}」页尚未接入 Web 版</div>
        <Muted>
          页签数据与布局已保留（路由 <code>{route}</code>），页面内容随 M5 页面迁移补齐。
        </Muted>
      </Card>
    </div>
  )
}

/** 地址里的页签不存在（被删或降级前的旧链接） */
function UnknownTab({ tabId, first }: { tabId: string; first: PanelTabDto }) {
  return (
    <Card>
      <div style={{ fontWeight: 600, marginBottom: 6 }}>页签不存在</div>
      <Muted>找不到页签「{tabId}」，它可能已被删除。</Muted>
      <div style={{ marginTop: 10, fontSize: 13 }}>
        <Link to={tabPath(first)} style={{ color: 'var(--primary)' }}>
          回到第一个页签
        </Link>
      </div>
    </Card>
  )
}

function EmptyTabs({ onRestore }: { onRestore: () => void }) {
  return (
    <Card>
      <div style={{ fontWeight: 600, marginBottom: 6 }}>没有可显示的页签</div>
      <Muted>
        页签可能被删空，或全部被隐藏了。恢复默认只会重新打开内置页签，
        不会删除你的卡片与自建页签。
      </Muted>
      <div style={{ marginTop: 10 }}>
        <button className="lb-btn lb-btn-primary" onClick={onRestore}>
          恢复默认页签
        </button>
      </div>
    </Card>
  )
}

function Muted({ children }: { children: ReactNode }) {
  return <div style={{ color: 'var(--on-surface-variant)', fontSize: 13 }}>{children}</div>
}

function ErrorText({ message }: { message: string }) {
  return <div style={{ color: 'var(--error)', fontSize: 13 }}>加载失败：{message}</div>
}
