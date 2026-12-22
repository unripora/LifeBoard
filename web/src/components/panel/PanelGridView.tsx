import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  GridStack,
  type GridStackHandle,
  type GridStackOptions,
} from 'gridstack/dist/react'
import 'gridstack/dist/gridstack.min.css'
import type { PanelCardDto, PanelTabDto } from '../../bridge/types'
import { Card } from '../Card'
import { PanelGridChrome } from './PanelGridChrome'
import { applyConfirmedFreeLayout } from './panelGridGapApply'
import { PanelGridDialogs } from './PanelGridDialogs'
import { PanelStackDialog, PanelStackMenu } from './PanelStackDialog'
import { bridge } from '../../bridge'
import {
  PanelActionsContext,
  PanelEditContext,
  PanelFitContext,
  PanelStackContext,
} from './panelContext'
import {
  GridEditMode,
  GridStackDropBridge,
  PanelGridGestureBridge,
  PanelCardWidget,
  PanelSelectionContext,
  PanelStackMenuContext,
} from './PanelGridEditControls'
import { usePanelStackState } from './usePanelStackState'
import { enterEditDomain, editSessionSnapshot, leaveEditDomain, subscribeEditSession } from '../../shell/editSession'
import { useGridContentFit } from './useGridContentFit'
import { usePanelGridDrop } from './panelGridDropHook'
import { labelOf, type TodoActions } from './PanelCards'
import {
  PANEL_GRID_COMPONENT,
  PANEL_GRID_DRAG_CANCEL,
  PANEL_GRID_MARGIN,
  PANEL_GRID_ROW_HEIGHT,
  PANEL_GRID_VERSION,
  buildGridWidgets,
  panelGridColumns,
  panelGridStorageKey,
  parsePanelGrid,
  type PanelGridItem,
} from './panelGrid'
import { useCharts } from '../../store/charts'
import { usePanels } from '../../store/panels'
import { useTasks } from '../../store/tasks'

/** 组件映射必须稳定，避免 GridStack 每次渲染都当成新的组件类型 */
const PANEL_GRID_COMPONENTS = { [PANEL_GRID_COMPONENT]: PanelCardWidget }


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
  controls,
}: {
  tab: PanelTabDto
  cards: PanelCardDto[]
  targets: PanelTabDto[]
  /** 由页面提供的工具条快捷入口（视图切换等），仅渲染在现有读数行右侧 */
  controls?: React.ReactNode
}) {
  const refreshCharts = useCharts((s) => s.refresh)
  const navigate = useNavigate()
  const refreshOverview = usePanels((s) => s.refreshOverview)
  const markDone = useTasks((s) => s.markDone)
  const setTaskEnabled = useTasks((s) => s.setEnabled)
  const removeTask = useTasks((s) => s.remove)
  const reevaluateTasks = useTasks((s) => s.reevaluate)

  const [editing, setEditing] = useState(false)
  useEffect(() => {
    if (!editing) return
    if (editSessionSnapshot() !== 'panel') setEditing(false)
  }, [editing])
  /** 顶栏编辑态变化后强制重渲染网格：编辑骨架不启动、所有点击/拖动不生效；退出后恢复。 */
  const [, bumpEditSessionRevision] = useState(0)
  useEffect(() => subscribeEditSession(() => bumpEditSessionRevision((v) => v + 1)), [])
  const headerEditing = editSessionSnapshot() === 'header'
  useEffect(() => {
    if (headerEditing && editing) {
      setEditing(false)
      leaveEditDomain('panel')
    }
  }, [headerEditing, editing])
  useEffect(() => () => leaveEditDomain('panel'), [])
  useEffect(() => {
    if (!editing || headerEditing) { setStackDialogId(null); setStackMenu(null) }
  }, [editing, headerEditing, tab.tabId])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [stackDialogId, setStackDialogId] = useState<string | null>(null)
  const [stackDialogNotice, setStackDialogNotice] = useState<string | null>(null)
  const [stackMenu, setStackMenu] = useState<{ stackId: string; x: number; y: number } | null>(null)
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

  const editingActive = editing && !headerEditing
  const editValue = useMemo(() => ({ editing: editingActive, busy, targets }), [editingActive, busy, targets])

  // 退出编辑态时清掉选中，避免下次进入时底部操作条还指着旧卡片
  useEffect(() => {
    if (!editingActive) setSelectedId(null)
  }, [editingActive])

  const selectionValue = useMemo(
    () => ({ editing: editingActive, selectedId, select: setSelectedId }),
    [editingActive, selectedId],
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

  // 列数只由「网格容器实测宽度」决定：不读 window.innerWidth。
  // WebView 里 innerWidth 可能与可见宽度不一致，用它算列数会让卡片被挤成一条。
  const [wrapEl, setWrapEl] = useState<HTMLDivElement | null>(null)
  const [wrapWidth, setWrapWidth] = useState(0)
  // 松手确认的计划随下一次React重挂载直接用于网格输入，不再额外写一次旧DOM/旧布局。
  const [confirmedGap, setConfirmedGap] = useState<{ layout: PanelGridItem[]; revision: number } | null>(null)
  // 叠放（海报墙）状态：叠表持久化、清理、每叠锚点/显隐（独立 settings 键，不改布局与库结构）。
  const { stacks, visible, contextValue: stackContextValue, persistStacks, cleanStacksWithLayout, stacksDataRef } = usePanelStackState({
    tabId: tab.tabId,
    cards,
    editing,
    gridItems,
    gridRef,
    onError: setError,
    openStackDialog: (id: string) => {
      setStackDialogNotice(null)
      setStackDialogId(id)
    },
  })
  const stackDialog = stackDialogId ? stacks.find((item) => item.cards.includes(stackDialogId)) ?? null : null
  const stackMenuRecord = stackMenu ? stacks.find((item) => item.id === stackMenu.stackId) ?? null : null
  const stackMenuValue = useMemo(() => ({
    openMenu: (stackId: string, x: number, y: number) => setStackMenu({ stackId, x, y }),
  }), [])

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
  // 间隙落点一经松手确认，下一次重挂载必须直接带同一份布局进GridStack；
  // 不能先以旧画面挂载、再load新坐标（原拖拽仍在收尾时会还原旧位置）。
  const liveLayout = confirmedGap?.layout ?? gridItems
  const widgets = useMemo(
    () =>
      liveLayout && columns > 0
        ? buildGridWidgets(visible, liveLayout, columns, tab.tabId)
        : [],
    // 间隙插入时布局先后是用户确认的精确计划；叠放表变化也必须进入 options，避免React GridStack包装
    // 以旧gridItems再load而覆盖刚写入的计划。平时同一stacks对象引用不变，不影响拖拽性能。
    [visible, liveLayout, stacks, columns, tab.tabId],
  )

  const options = useMemo<GridStackOptions>(
    () => ({
      // 本次交由GridStack初始化的准确布局；React包装器比较options签名决定是否load。
      // 固定列数，不再交给 GridStack 的 columnOpts 动态判断：
      // 列数由上面的容器实测宽度算出，避免 WebView 里二次测量不一致。
      column: Math.max(1, columns),
      cellHeight: PANEL_GRID_ROW_HEIGHT,
      margin: PANEL_GRID_MARGIN,
      // 自动补充（默认）会向上压实；自由排列停在放置位置，可留空行/空列
      float: freeLayout === true,
      // 编辑拖动由300ms落点门确认，GridStack 自带边缘自动滚动会把正在瞄准的间隙滚走；
      // 只在编辑态禁用（普通浏览、起手快速上下滑滚屏不经过原生drag，不受影响）。
      // 自由排列间隙判定时需要画面原地稳定；其他编辑/浏览仍保留浏览器正常滚动。
      draggable: { cancel: PANEL_GRID_DRAG_CANCEL, scroll: editing && freeLayout !== true },
      // 右侧/底部/右下角都能缩放；编辑态由 CSS 常显手柄
      resizable: { handles: 'e, se, s', autoHide: false },
      // 初始关闭手势，编辑态由 GridEditMode 打开（见其注释）
      disableDrag: true,
      disableResize: true,
      children: widgets,
    }),
    [columns, editing, freeLayout, widgets],
  )

  // GridStack 的 updateOptions 不会自动增删 widget：卡片集合、列数、排列模式或容器宽度
  // 一变就重建网格。宽度按 24px 分桶，避免窗口拖动时每像素重建。
  const widthBucket = Math.round(wrapWidth / 24)
  const gridKey = useMemo(
    () =>
      `${freeLayout === true ? 'free' : 'auto'}:${columns}:${widthBucket}:${visible
        .map((card) => card.cardId)
        .join(',')}:${stacks.map((item) => `${item.id}:${item.baseCardId}:${item.cards.join(',')}`).join(';')}:${confirmedGap?.revision ?? 0}`,
    [freeLayout, columns, widthBucket, visible, stacks, confirmedGap?.revision],
  )

  const writeLayout = useCallback((items: PanelGridItem[]) => {
    setGridItems(items)
    void bridge
      .call('settings.set', { key: storageKey, value: JSON.stringify({ v: PANEL_GRID_VERSION, items }) })
      .catch(() => setError('保存面板布局失败'))
  }, [storageKey])

  // 拖放/缩放结束：叠放几何计算在全屏像素域，GridStack 仍负责正常布局；逻辑见 panelGridDropHook.ts。
  const { pickDragStart, pickDrop, finishResize, captureLayout, gapRevision, gapLayout } = usePanelGridDrop({
    editing: editing && !headerEditing,
    gridRef,
    tabId: tab.tabId,
    visible,
    stacksDataRef,
    writeLayout,
    persistStacks,
    cleanStacksWithLayout,
    setNotice,
    savedItems: gridItems ?? [],
    allCards: cards,
  })
  useEffect(() => {
    if (gapLayout) setConfirmedGap({ layout: gapLayout, revision: gapRevision })
  }, [gapRevision, gapLayout])
  const cardsContainerRef = useRef<HTMLDivElement | null>(null)

  const commitFit = useCallback(() => captureLayout(), [captureLayout])
  const fitToContent = useGridContentFit(gridRef, commitFit)
  const fitValue = useMemo(() => ({ fitToContent }), [fitToContent])
  useEffect(() => applyConfirmedFreeLayout(gridRef.current?.getGrid(), confirmedGap?.layout, PANEL_GRID_ROW_HEIGHT), [confirmedGap])

  const editingChart = editingChartId
    ? cards.find((card) => card.cardId === editingChartId) ?? null
    : null
  const rebinding = rebindingId
    ? cards.find((card) => card.cardId === rebindingId) ?? null
    : null

  return (
    <PanelSelectionContext.Provider value={selectionValue}>
      <PanelStackContext.Provider value={stackContextValue}>
      <PanelStackMenuContext.Provider value={stackMenuValue}>
      <PanelFitContext.Provider value={fitValue}>
        <PanelActionsContext.Provider value={actionsValue}>
      <PanelEditContext.Provider value={editValue}>
        <PanelGridChrome
          total={all}
          hiddenCount={hidden}
          stackCount={stacks.length}
          editing={editing}
          lockedByHeader={headerEditing}
          freeLayout={freeLayout}
          notice={notice}
          error={error}
          controls={controls}
          onToggleFree={() => {
            if (headerEditing) return
            const next = !(freeLayout === true)
            setFreeLayout(next)
            void bridge
              .call('settings.set', { key: freeKey, value: next ? 'true' : 'false' })
              .catch(() => undefined)
          }}
          onAdd={() => {
            if (!headerEditing) setDialogOpen(true)
          }}
          onToggleEdit={() => {
            setStackDialogId(null)
            setStackDialogNotice(null)
            if (headerEditing) return
            if (editing) {
              setEditing(false)
              leaveEditDomain('panel')
              setSelectedId(null)
            } else if (enterEditDomain('panel')) {
              setEditing(true)
            }
            setError(null)
            setNotice(null)
          }}
        />
        <div
          className="lb-panel-body"
          data-locked-by={headerEditing ? 'header' : undefined}
          aria-hidden={headerEditing || undefined}
          {...(headerEditing ? ({ inert: '' } as Record<string, string>) : {})}
        >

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
            ref={(el) => { cardsContainerRef.current = el; setWrapEl(el) }}
            className={`lb-gs-wrap${all === 0 && !editing ? ' lb-gs-wrap-empty' : ''}`}
          >
            {columns > 0 && (
              <GridStack
                key={gridKey}
                ref={gridRef}
                options={options}
                components={PANEL_GRID_COMPONENTS}
                className={`lb-gs${editing ? ' lb-gs-editing' : ''}`}
                onResizeStop={finishResize}
              >
                <GridEditMode editing={editing && !headerEditing} />
                <PanelGridGestureBridge enabled={editing && !headerEditing} />
                <GridStackDropBridge enabled={editing && !headerEditing} onStart={pickDragStart} onDrop={pickDrop} />
              </GridStack>
            )}
          </div>
        )}
        {editing && !headerEditing && stackMenuRecord && stackMenu && (
          <PanelStackMenu
            label={`叠放组 · ${stackMenuRecord.cards.length} 张`}
            x={stackMenu.x}
            y={stackMenu.y}
            onClose={() => setStackMenu(null)}
            onEdit={() => {
              setStackMenu(null)
              setStackDialogNotice(null)
              setStackDialogId(stackMenuRecord.baseCardId)
            }}
          />
        )}
        {editing && stackDialog && !headerEditing && (
          <PanelStackDialog
            members={stackDialog.cards.map((id) => { const c = cards.find((item) => item.cardId === id); return { id, type: c?.type, title: labelOf(c?.type ?? '') || id } })}
            onDetach={(id) => {
              stackContextValue.detach?.(id)
              setSelectedId(null)
              // 只剩1张会自动散叠；仍有两张以上时留在该叠管理弹窗可逐张移出
              const remaining = stackDialog.cards.filter((c) => c !== id).length
              if (remaining <= 1) setStackDialogId(null)
              else setStackDialogNotice(`已从叠放组移出 1 张，当前 ${remaining} 张同尺寸卡仍叠放`)
            }}
            onClose={() => setStackDialogId(null)}
            notice={stackDialogNotice}
          />
        )}
        {!headerEditing && (
        <PanelGridDialogs
          tab={tab}
          cards={cards}
          editing={editing}
          selectedCard={selectedCard}
          dialogOpen={dialogOpen}
          editingChart={editingChart}
          rebinding={rebinding}
          run={run}
          onDialogClose={() => setDialogOpen(false)}
          onCancelChart={() => setEditingChartId(null)}
          onCloseRebind={() => setRebindingId(null)}
          onRebindPicked={() => setRebindingId(null)}
          onClearSelection={() => setSelectedId(null)}
        />
        )}
        </div>
      </PanelEditContext.Provider>
        </PanelActionsContext.Provider>
      </PanelFitContext.Provider>
      </PanelStackMenuContext.Provider>
      </PanelStackContext.Provider>
  </PanelSelectionContext.Provider>
  )
}
