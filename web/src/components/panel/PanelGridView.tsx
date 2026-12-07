import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  GridStack,
  useGridStack,
  type GridStackHandle,
  type GridStackOptions,
} from 'gridstack/dist/react'
import 'gridstack/dist/gridstack.min.css'
import type { PanelCardDto, PanelTabDto } from '../../bridge/types'
import { Card } from '../Card'
import { bridge } from '../../bridge'
import { AddCardDialog } from './AddCardDialog'
import { ChartConfigDialog } from './ChartConfigDialog'
import { PanelCardEditSlot, PanelCardItem } from './PanelCardItem'
import { RebindMetricDialog } from './RebindMetricDialog'
import { PanelActionsContext, PanelEditContext, PanelFitContext } from './panelContext'
import type { TodoActions } from './PanelCards'
import {
  PANEL_GRID_COMPONENT,
  PANEL_GRID_DRAG_CANCEL,
  PANEL_GRID_MARGIN,
  PANEL_GRID_ROW_HEIGHT,
  PANEL_GRID_VERSION,
  buildGridWidgets,
  capturePanelGrid,
  panelGridColumns,
  panelGridStorageKey,
  parsePanelGrid,
  type PanelGridItem,
} from './panelGrid'
import { useCharts } from '../../store/charts'
import { usePanels } from '../../store/panels'
import { useTasks } from '../../store/tasks'

/**
 * 编辑态的卡片选择：点击卡片选中，操作条固定在页面底部。
 *
 * 操作条不放进网格单元，是为了让卡片在编辑态保持与非编辑态完全相同的高度，
 * 预览效果才与实际显示一致。
 */
const PanelSelectionContext = createContext<{
  editing: boolean
  selectedId: string | null
  select: (cardId: string) => void
}>({ editing: false, selectedId: null, select: () => undefined })

/**
 * GridStack 的受控 widget。
 *
 * `save()` 会把 `props` 一起序列化，所以这里只放 cardId / tabId 两个字符串；
 * 卡片内容与编辑条各自从 store/Context 取数据，不依赖 GridStack 的选项对象。
 */
function PanelCardWidget({ cardId, tabId }: { cardId?: unknown; tabId?: unknown }) {
  const { editing, selectedId, select } = useContext(PanelSelectionContext)
  if (typeof cardId !== 'string' || typeof tabId !== 'string') return null
  return (
    <div
      className={`lb-gsitem${selectedId === cardId ? ' lb-gsitem-selected' : ''}`}
      // 编辑态点击只做选择：拦下卡片内部按钮，避免调布局时误触发签到等动作
      onClickCapture={(event) => {
        if (!editing) return
        event.preventDefault()
        event.stopPropagation()
        select(cardId)
      }}
    >
      <PanelCardItem cardId={cardId} tabId={tabId} />
    </div>
  )
}

/** 组件映射必须稳定，避免 GridStack 每次渲染都当成新的组件类型 */
const PANEL_GRID_COMPONENTS = { [PANEL_GRID_COMPONENT]: PanelCardWidget }

/**
 * 编辑态开关。
 *
 * 不把 disableDrag/disableResize 放进 options：选项签名一变，包装器就会调用
 * `updateOptions`，而它会重新 `load(children)`，把用户刚拖好的位置覆盖掉。
 * 这里用命令式开关，只切换拖拽/缩放手势。
 */
function GridEditMode({ editing }: { editing: boolean }) {
  const { grid, layoutVersion } = useGridStack()
  useEffect(() => {
    if (!grid) return
    grid.enableMove(editing)
    grid.enableResize(editing)
  }, [grid, layoutVersion, editing])
  return null
}

/**
 * 卡片网格与编辑态（M5b-B / GridStack 版）。
 *
 * 桌面与 Android 共用：拖动排序、右侧/底部/右下角缩放，列数随窗口宽度切换。
 * 布局只在 dragstop/resizestop 落库（防抖 200ms），change 事件不写 settings。
 */
export function PanelGrid({
  tab,
  cards,
  targets,
}: {
  tab: PanelTabDto
  cards: PanelCardDto[]
  targets: PanelTabDto[]
}) {
  const refreshCharts = useCharts((s) => s.refresh)
  const navigate = useNavigate()
  const refreshOverview = usePanels((s) => s.refreshOverview)
  const markDone = useTasks((s) => s.markDone)
  const setTaskEnabled = useTasks((s) => s.setEnabled)
  const removeTask = useTasks((s) => s.remove)
  const reevaluateTasks = useTasks((s) => s.reevaluate)

  const [editing, setEditing] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingChartId, setEditingChartId] = useState<string | null>(null)
  const [rebindingId, setRebindingId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const gridRef = useRef<GridStackHandle | null>(null)
  // null = 还没读完布局，先不挂网格，避免先按默认位置画一帧再跳
  const [gridItems, setGridItems] = useState<PanelGridItem[] | null>(null)
  // null = 还没读完排列模式；false = 自动补充（默认），true = 自由排列（允许留空）
  const [freeLayout, setFreeLayout] = useState<boolean | null>(null)
  const busyRef = useRef(false)
  const storageKey = panelGridStorageKey(tab.tabId)
  const freeKey = `web.panel.grid.free.${tab.tabId}`

  // 卡片位置与排列模式按页签存 settings：一行 JSON + 一个布尔，不碰数据库结构
  useEffect(() => {
    let cancelled = false
    setGridItems(null)
    setFreeLayout(null)
    const loadLayout = async () => {
      try {
        const [layout, free] = await Promise.all([
          bridge.call('settings.get', { key: storageKey }),
          bridge.call('settings.get', { key: freeKey }),
        ])
        if (cancelled) return
        setGridItems(parsePanelGrid(layout) ?? [])
        setFreeLayout(free === 'true')
      } catch {
        if (!cancelled) {
          setGridItems([])
          setFreeLayout(false)
        }
      }
    }
    void loadLayout()
    window.addEventListener('lb:sync-applied', loadLayout)
    return () => {
      cancelled = true
      window.removeEventListener('lb:sync-applied', loadLayout)
    }
  }, [storageKey, freeKey])

  /** 统一的忙碌/错误兜底；回调本身保持稳定，不随渲染变化 */
  const run = useCallback((action: () => Promise<boolean>, failMessage: string) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    setNotice(null)
    void action()
      .then((ok) => {
        if (!ok) setError(failMessage)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => {
        busyRef.current = false
        setBusy(false)
      })
  }, [])

  const handleMarkDone = useCallback(
    (taskId: number) => {
      if (busyRef.current) return
      busyRef.current = true
      setBusy(true)
      setError(null)
      setNotice(null)
      void markDone(taskId)
        .then((result) => {
          if (!result.ok) setError(result.message ?? '打卡失败')
        })
        .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
        .finally(() => {
          busyRef.current = false
          setBusy(false)
        })
    },
    [markDone],
  )

  const reevaluate = useCallback(() => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    setNotice(null)
    void reevaluateTasks()
      .then((count) => setNotice(`已重新判定 ${count} 个任务`))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => {
        busyRef.current = false
        setBusy(false)
      })
  }, [reevaluateTasks])

  const openSourceHealth = useCallback((actionKey: string) => {
    setError(null)
    void bridge
      .call('panel.sourceHealth.open', { actionKey })
      .then((ok) => {
        if (!ok) setError('这个数据源没有可跳转的授权页面')
      })
      .catch(() => setError('打开系统设置失败'))
  }, [])

  const refreshHealth = useCallback(() => {
    setError(null)
    setNotice(null)
    void refreshOverview(tab.tabId)
      .then(() => setNotice('已重新检测数据源状态'))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }, [refreshOverview, tab.tabId])

  const openChartConfig = useCallback((cardId: string) => setEditingChartId(cardId), [])
  const openRebind = useCallback((cardId: string) => setRebindingId(cardId), [])

  const todoActions = useMemo<TodoActions>(
    () => ({
      add: () => navigate('/task/new'),
      markDone: (taskId: number) => handleMarkDone(taskId),
      toggle: (taskId: number, enabled: boolean) =>
        run(() => setTaskEnabled(taskId, enabled), '切换任务状态失败'),
      edit: (taskId: number) => navigate(`/task/${taskId}`),
      remove: (taskId: number) =>
        run(() => removeTask(taskId), '删除任务失败：可能已被删除'),
    }),
    [navigate, handleMarkDone, setTaskEnabled, removeTask, run],
  )

  // Context 值在页签生命周期内保持稳定：拖动时不带动卡片内容重渲染
  const actionsValue = useMemo(
    () => ({
      run,
      todoActions,
      reevaluate,
      openSourceHealth,
      refreshHealth,
      openChartConfig,
      openRebind,
    }),
    [run, todoActions, reevaluate, openSourceHealth, refreshHealth, openChartConfig, openRebind],
  )

  const editValue = useMemo(() => ({ editing, busy, targets }), [editing, busy, targets])

  // 退出编辑态时清掉选中，避免下次进入时底部操作条还指着旧卡片
  useEffect(() => {
    if (!editing) setSelectedId(null)
  }, [editing])

  const selectionValue = useMemo(
    () => ({ editing, selectedId, select: setSelectedId }),
    [editing, selectedId],
  )
  const selectedCard = selectedId
    ? (cards.find((card) => card.cardId === selectedId) ?? null)
    : null

  // 图表卡的身份是配置：卡片列表或某张卡的配置一变就重读本页页签的读数
  const chartSignature = cards
    .filter((card) => card.type === 'CHART')
    .map((card) => `${card.cardId}:${card.configJson ?? ''}`)
    .join('|')

  useEffect(() => {
    const refresh = () => void refreshCharts(tab.tabId)
    refresh()
    window.addEventListener('lb:sync-applied', refresh)
    return () => window.removeEventListener('lb:sync-applied', refresh)
  }, [tab.tabId, chartSignature, refreshCharts])

  const all = cards.length
  const hidden = cards.filter((card) => !card.enabled).length
  // 引用保持稳定：否则每次渲染都会生成新数组，网格会反复同步
  const visible = useMemo(
    () => (editing ? cards : cards.filter((card) => card.enabled)),
    [cards, editing],
  )

  // 列数只由「网格容器实测宽度」决定：不读 window.innerWidth。
  // WebView 里 innerWidth 可能与可见宽度不一致，用它算列数会让卡片被挤成一条。
  const [wrapEl, setWrapEl] = useState<HTMLDivElement | null>(null)
  const [wrapWidth, setWrapWidth] = useState(0)

  useEffect(() => {
    if (!wrapEl) return
    const measure = () => {
      const width = Math.round(wrapEl.getBoundingClientRect().width)
      if (width > 0) setWrapWidth(width)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(wrapEl)
    return () => observer.disconnect()
  }, [wrapEl])

  const columns = wrapWidth > 0 ? panelGridColumns(wrapWidth) : 0
  const widgets = useMemo(
    () =>
      gridItems && columns > 0
        ? buildGridWidgets(visible, gridItems, columns, tab.tabId)
        : [],
    [visible, gridItems, columns, tab.tabId],
  )

  const options = useMemo<GridStackOptions>(
    () => ({
      // 固定列数，不再交给 GridStack 的 columnOpts 动态判断：
      // 列数由上面的容器实测宽度算出，避免 WebView 里二次测量不一致。
      column: Math.max(1, columns),
      cellHeight: PANEL_GRID_ROW_HEIGHT,
      margin: PANEL_GRID_MARGIN,
      // 自动补充（默认）会向上压实；自由排列停在放置位置，可留空行/空列
      float: freeLayout === true,
      draggable: { cancel: PANEL_GRID_DRAG_CANCEL },
      // 右侧/底部/右下角都能缩放；编辑态由 CSS 常显手柄
      resizable: { handles: 'e, se, s', autoHide: false },
      // 初始关闭手势，编辑态由 GridEditMode 打开（见其注释）
      disableDrag: true,
      disableResize: true,
      children: widgets,
    }),
    [columns, freeLayout, widgets],
  )

  // GridStack 的 updateOptions 不会自动增删 widget：卡片集合、列数、排列模式或容器宽度
  // 一变就重建网格。宽度按 24px 分桶，避免窗口拖动时每像素重建。
  const widthBucket = Math.round(wrapWidth / 24)
  const gridKey = useMemo(
    () =>
      `${freeLayout === true ? 'free' : 'auto'}:${columns}:${widthBucket}:${visible
        .map((card) => card.cardId)
        .join(',')}`,
    [freeLayout, columns, widthBucket, visible],
  )

  /** 拖动或缩放结束后将几何折回 12 列并保存，切页后也能保留。 */
  function captureLayout() {
    const grid = gridRef.current?.getGrid()
    if (!grid) return
    const items = capturePanelGrid(grid.engine.nodes, grid.getColumn())
    setGridItems(items)
    void bridge
      .call('settings.set', {
        key: storageKey,
        value: JSON.stringify({ v: PANEL_GRID_VERSION, items }),
      })
      .catch(() => setError('保存面板布局失败'))
  }

  // 插件卡按内容像素高度自适应：把内容高度折算成 20px 行高下的行数，更新网格项
  const captureRef = useRef<() => void>(() => undefined)
  captureRef.current = captureLayout
  const fitTimer = useRef<number | null>(null)
  const fitToContent = useCallback((cardId: string, contentHeight: number) => {
    const grid = gridRef.current?.getGrid()
    if (!grid) return
    const element = grid.getGridItems().find((item) => {
      const node = (item as unknown as { gridstackNode?: { id?: string } }).gridstackNode
      return node?.id === cardId
    })
    if (!element) return
    const node = (element as unknown as { gridstackNode?: { h?: number } }).gridstackNode
    // 项像素高度 = h × 行高 − 间距，因此 h = ceil((内容高度 + 间距) / 行高)
    const desired = Math.max(
      8,
      Math.min(
        40,
        Math.ceil((contentHeight + PANEL_GRID_MARGIN) / PANEL_GRID_ROW_HEIGHT),
      ),
    )
    if (Math.abs((node?.h ?? 0) - desired) < 1) return
    grid.update(element, { h: desired })
    if (fitTimer.current !== null) window.clearTimeout(fitTimer.current)
    // 内容轮询会反复触发测量，保存做 400ms 防抖
    fitTimer.current = window.setTimeout(() => {
      fitTimer.current = null
      captureRef.current()
    }, 400)
  }, [])
  const fitValue = useMemo(() => ({ fitToContent }), [fitToContent])

  const editingChart = editingChartId
    ? cards.find((card) => card.cardId === editingChartId) ?? null
    : null
  const rebinding = rebindingId
    ? cards.find((card) => card.cardId === rebindingId) ?? null
    : null

  return (
    <PanelSelectionContext.Provider value={selectionValue}>
      <PanelFitContext.Provider value={fitValue}>
        <PanelActionsContext.Provider value={actionsValue}>
      <PanelEditContext.Provider value={editValue}>
        <div className="lb-panel-toolbar">
          <span className="lb-card-muted">
            {all} 张卡片{hidden > 0 ? ` · ${hidden} 张已隐藏` : ''}
          </span>
          <div className="lb-panel-toolbar-actions">
            {editing && (
              <button
                className="lb-btn"
                onClick={() => {
                  const next = !(freeLayout === true)
                  setFreeLayout(next)
                  void bridge
                    .call('settings.set', { key: freeKey, value: next ? 'true' : 'false' })
                    .catch(() => undefined)
                }}
              >
                {freeLayout === true ? '改为自动排列' : '改为自由排列'}
              </button>
            )}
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

        {error && <div className="lb-form-error lb-mt-2">{error}</div>}
        {notice && <div className="lb-card-muted lb-mt-2">{notice}</div>}

        {all === 0 && !editing && (
          <div className="lb-mt-4">
            <Card>
              <div className="lb-section-heading">这个页签还没有卡片</div>
              <div className="lb-muted-md">点「编辑布局」后添加卡片。</div>
            </Card>
          </div>
        )}

        {gridItems !== null && freeLayout !== null && (
          <div
            ref={setWrapEl}
            className={`lb-gs-wrap${all === 0 && !editing ? ' lb-gs-wrap-empty' : ''}`}
          >
            {columns > 0 && (
              <GridStack
                key={gridKey}
                ref={gridRef}
                options={options}
                components={PANEL_GRID_COMPONENTS}
                className={`lb-gs${editing ? ' lb-gs-editing' : ''}`}
                onDragStop={captureLayout}
                onResizeStop={captureLayout}
              >
                <GridEditMode editing={editing} />
              </GridStack>
            )}
          </div>
        )}

        {dialogOpen && (
          <AddCardDialog tabId={tab.tabId} cards={cards} onClose={() => setDialogOpen(false)} />
        )}

        {editingChart && (
          <ChartConfigDialog
            initial={editingChart.configJson}
            onCancel={() => setEditingChartId(null)}
            onConfirm={(configJson) => {
              const card = editingChart
              setEditingChartId(null)
              run(
                () => usePanels.getState().updateCardConfig(tab.tabId, card.cardId, configJson),
                '图表配置保存失败：配置可能不完整',
              )
            }}
          />
        )}

        {rebinding && (
          <RebindMetricDialog
            disabled={occupiedBindings(cards, rebinding.cardId)}
            onPick={(sourceKey, metricKey, instanceId) => {
              const card = rebinding
              run(async () => {
                const ok = await usePanels
                  .getState()
                  .rebindCardMetric(tab.tabId, card.cardId, sourceKey, metricKey, instanceId)
                if (ok) setRebindingId(null)
                return ok
              }, '换源失败：这个指标可能已被本页签的另一张卡使用')
            }}
            onClose={() => setRebindingId(null)}
          />
        )}

        {editing && (
          <div className="lb-edit-dock">
            {selectedCard ? (
              <>
                <PanelCardEditSlot cardId={selectedCard.cardId} tabId={tab.tabId} />
                <button className="lb-btn" onClick={() => setSelectedId(null)}>
                  取消选择
                </button>
              </>
            ) : (
              <span className="lb-card-muted">点击卡片，在底部操作它</span>
            )}
          </div>
        )}
      </PanelEditContext.Provider>
        </PanelActionsContext.Provider>
      </PanelFitContext.Provider>
  </PanelSelectionContext.Provider>
  )
}

/** 本页签其他指标卡已占用的绑定（换源时禁用）；账号实例不同不算占用 */
function occupiedBindings(cards: PanelCardDto[], currentCardId: string): Set<string> {
  const taken = new Set<string>()
  for (const card of cards) {
    if (card.type !== 'METRIC' || card.cardId === currentCardId) continue
    if (!card.sourceKey) continue
    taken.add(`${card.sourceKey}:${card.instanceId ?? ''}:${card.metricKey ?? ''}`)
  }
  return taken
}
