/**
 * 面板网格拖放 / 缩放提交的副作用 hook：只负责把 GridStack 事件接入持久化与叠表，
 * 纯决策计算留在 panelGridDropSession.ts。
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react'
import type { GridStackHandle } from 'gridstack/dist/react'
import type { PanelCardDto } from '../../bridge/types'
import type { PanelGridItem } from './panelGrid'
import { buildGridWidgets, capturePanelGrid } from './panelGrid'
import { beginDrop, captureDropItems, previewStackForTarget, resolveDrop, type DropState } from './panelGridDropSession'
import type { GridStack } from 'gridstack'
import { editVisibleCards, type PanelStack as StackRecord } from './panelStackModel'
import { HoverDwell } from './panelGridDwell'
import { attachGridDwellGate } from './panelGridDwellGate'

const PREVIEW_VARS = ['--lb-stack-left', '--lb-stack-top', '--lb-stack-width', '--lb-stack-height'] as const

function toDisplayLayout(layout: readonly PanelGridItem[], visible: readonly PanelCardDto[]): { id: string; x: number; y: number; w: number; h: number }[] {
  const shown = new Set(visible.map((card) => card.cardId))
  return layout.filter((item) => shown.has(item.id)).map((item) => ({ id: item.id, x: item.x, y: item.y, w: item.w, h: item.h }))
}

export function usePanelGridDrop(args: {
  editing: boolean
  gridRef: RefObject<GridStackHandle | null>
  tabId: string
  visible: PanelCardDto[]
  stacksDataRef: RefObject<{ stacks: StackRecord[]; saved: string }>
  writeLayout: (items: PanelGridItem[]) => void
  persistStacks: (raw: StackRecord[], layout?: readonly PanelGridItem[]) => StackRecord[]
  cleanStacksWithLayout: (raw: StackRecord[], layout: PanelGridItem[]) => StackRecord[]
  setNotice: (message: string) => void
  savedItems: PanelGridItem[]
  allCards: PanelCardDto[]
}) {
  const { editing, gridRef, tabId, visible, stacksDataRef, writeLayout, persistStacks, cleanStacksWithLayout, setNotice, savedItems, allCards } = args
  const savedItemsRef = useRef(savedItems)
  savedItemsRef.current = savedItems
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const dropStateRef = useRef<DropState | null>(null)
  const handledDropTokenRef = useRef(0)
  const dropTokenRef = useRef(0)
  const dwellRef = useRef<HoverDwell | null>(null)
  const gateRef = useRef<{ dispose: () => void; updatePoint: (p: { x: number; y: number } | null) => void } | null>(null)
  const previewTargetRef = useRef<HTMLElement | null>(null)

  const clearPreview = useCallback(() => {
    const grid = gridRef.current?.getGrid()
    if (previewTargetRef.current) previewTargetRef.current.classList.remove('lb-gs-stack-preview-target')
    if (grid) {
      for (const el of grid.el.querySelectorAll<HTMLElement>('.lb-gs-stack-preview-target')) {
        el.classList.remove('lb-gs-stack-preview-target')
      }
      grid.el.classList.remove('lb-gs-stack-preview')
      delete grid.el.dataset.lbStackLabel
      for (const name of PREVIEW_VARS) grid.el.style.removeProperty(name)
    }
    previewTargetRef.current = null
  }, [gridRef])

  const cleanupGate = useCallback(() => {
    const gate = gateRef.current
    gateRef.current = null
    gate?.dispose()
    clearPreview()
    dwellRef.current = null
  }, [clearPreview])

  useEffect(() => () => cleanupGate(), [cleanupGate, tabId])
  useEffect(() => {
    if (!editing) cleanupGate()
  }, [cleanupGate, editing])

  const captureLayout = useCallback(() => {
    const grid = gridRef.current?.getGrid()
    if (!grid) return
    const captured = capturePanelGrid(grid.engine.nodes, grid.getColumn())
    const ids = new Set(captured.map((item) => item.id))
    // 不回退还没在界面显示的叠成员坐标
    const missing = savedItemsRef.current.filter((item) => !ids.has(item.id))
    writeLayout([...captured, ...missing])
  }, [gridRef, writeLayout])

  /** 网格只画锚点：合并网格中的当前几何与暂不显示（但未删除）的叠成员原布局，防保存丢失。 */
  const captureAllLayout = useCallback((captured: readonly PanelGridItem[]): PanelGridItem[] => {
    const current = new Map(captured.map((item) => [item.id, { ...item }]))
    const all: PanelGridItem[] = []
    for (const item of captured) all.push({ ...item })
    const known = new Set(captured.map((item) => item.id))
    for (const old of savedItemsRef.current) {
      if (!known.has(old.id)) all.push({ ...old })
      void current
    }
    return all
  }, [])
  const writeAllLayout = useCallback((captured: readonly PanelGridItem[]) => writeLayout(captureAllLayout(captured)), [captureAllLayout, writeLayout])

  const pickDragStart = useCallback(
    (event: Event) => {
      const grid = gridRef.current?.getGrid()
      if (!grid || dropStateRef.current) return
      cleanupGate()
      const dragged = (event as Event & { target?: { gridstackNode?: { id?: string } } }).target?.gridstackNode?.id ?? ''
      const node = (event as Event & { target?: { gridstackNode?: GridStack['engine']['nodes'][number] } }).target?.gridstackNode
      if (!dragged || !node) return
      const active = captureDropItems(grid)
      const activeIds = new Set(active.map((item) => item.id))
      const all = [...active, ...savedItemsRef.current.filter((item) => !activeIds.has(item.id))]
      const next = beginDrop(dragged, all, dropTokenRef.current)
      setNotice('正在拖动…先移动只跟手；在落点停住约0.3秒显示预览，松手确认，没停够松手取消')
      dropTokenRef.current = next.token
      dropStateRef.current = next
      // 原生拖拽已开始；从此格移动/让位必须由「手指在落点停留满 0.3s」放行，不是松手计时。
      const dwell = new HoverDwell()
      dwellRef.current = dwell
      gateRef.current = attachGridDwellGate(grid as unknown as Parameters<typeof attachGridDwellGate>[0], node, dwell, {
        onStackPreview: (targetId) => {
          clearPreview()
          const target = grid.getGridItems().find((el) => el.gridstackNode?.id === targetId)
          if (target) {
            const preview = previewStackForTarget({
              state: next,
              targetId,
              grid: { engine: grid.engine, getColumn: () => grid.getColumn() },
              stacks: stacksDataRef.current?.stacks ?? [],
            })
            const gridRect = grid.el.getBoundingClientRect()
            const targetRect = target.getBoundingClientRect()
            target.classList.add('lb-gs-stack-preview-target')
            grid.el.classList.add('lb-gs-stack-preview')
            grid.el.dataset.lbStackLabel = `松手叠成 ${preview?.total ?? 2} 张`
            grid.el.style.setProperty('--lb-stack-left', `${targetRect.left - gridRect.left}px`)
            grid.el.style.setProperty('--lb-stack-top', `${targetRect.top - gridRect.top}px`)
            grid.el.style.setProperty('--lb-stack-width', `${targetRect.width}px`)
            grid.el.style.setProperty('--lb-stack-height', `${targetRect.height}px`)
            previewTargetRef.current = target
          }
        },
        onStackPreviewClear: clearPreview,
        onGridAzul: () => setNotice('已停留 0.3 秒：卡片让位，可松手确认；叠放请停在同尺寸卡中心'),
        onGridPreviewUndo: () => {
          type RollbackNode = GridStack['engine']['nodes'][number] & { _lastUiPosition?: unknown; _lastTried?: unknown; _moving?: boolean; _resizing?: boolean }
          const nativeGrid = gridRef.current?.getGrid() as unknown as (GridStack & {
            cancelDrag?: () => void
            _writePosAttr?: (el: HTMLElement, node: object) => void
            _sortDom?: () => void
            _updateContainerHeight?: () => void
          }) | null
          const currentDrag = dropStateRef.current
          if (!nativeGrid || !currentDrag || currentDrag !== next) return
          // 用引擎 undo 而非 grid.load：保留同一个跟手的拖拽实例/React DOM；此预览尚未写盘。
          // 不调用 cancelDrag（它会结束本次原生拖动手势）；仅按 dragstart 的完整快照还原各节点和 DOM。
          // 连续推挤后的坐标不能只信当前引擎基线。
          const cols = Math.max(1, nativeGrid.getColumn())
          const ratio = cols / 12
          for (const rawItem of nativeGrid.engine.nodes) {
            const saved = currentDrag.restoreItems.find((x) => x.id === rawItem.id)
            if (!saved) continue
            rawItem.x = Math.round(saved.x * ratio)
            rawItem.y = saved.y
            rawItem.w = Math.max(1, Math.round(saved.w * ratio))
            rawItem.h = saved.h
            ;(rawItem as RollbackNode & { _orig?: unknown })._orig = { x: rawItem.x, y: rawItem.y, w: rawItem.w, h: rawItem.h }
          }
          // 节点临时标记 _moving 会让 _writePosAttr 跳过写位置；这是仍在跟手拖动的活 DOM，不是重新加载。
          for (let index = 0; index < nativeGrid.engine.nodes.length; index += 1) {
            const currentItem = nativeGrid.engine.nodes[index]
            const item = currentItem as RollbackNode
            delete item._lastTried
            delete item._moving
            delete item._resizing
            if (item.el) {
              const liveNode = item.el.gridstackNode as RollbackNode | undefined
              delete liveNode?._moving
              delete liveNode?._resizing
              nativeGrid._writePosAttr?.(item.el, item)
            }
          }
          nativeGrid._updateContainerHeight?.()
          nativeGrid._sortDom?.()
          setNotice('已离开上一个落点，旧预览已撤回；在新的落点重新停留约 0.3 秒')
        },
      })
    },
    [clearPreview, cleanupGate, gridRef, setNotice, tabId],
  )

  /**
   * 松手是确认动作，不再等任何计时：只有「手指仍按着」且在目标停留满 0.3 秒并锁定为
   * stack 预览，才把原布局还原成锚点叠表；否则保存 GridStack 已让位的布局/原样收回。
   */
  const pickDrop = useCallback(
    (event: Event) => {
      const grid = gridRef.current?.getGrid()
      const state = dropStateRef.current
      const dwell = dwellRef.current
      dropStateRef.current = null
      cleanupGate()
      if (!grid || !state) return
      const wasLocked = dwell?.lockedKind() ?? null
      if (wasLocked === 'stack') {
        const plan = resolveDrop({
          state,
          event,
          grid: {
            engine: grid.engine,
            getColumn: () => grid.getColumn(),
            cellWidth: () => grid.cellWidth(),
            el: grid.el,
          },
          stacks: stacksDataRef.current?.stacks ?? [],
          handledToken: handledDropTokenRef.current,
        })
        if (plan.kind !== 'stack') return
        handledDropTokenRef.current = state.token
        const nextVisible = editVisibleCards(allCards, plan.stacks)
        grid.load(buildGridWidgets(nextVisible, toDisplayLayout(plan.restoreItems, nextVisible), grid.getColumn(), tabId), false)
        writeAllLayout(plan.restoreItems)
        persistStacks(plan.stacks, plan.restoreItems)
        setNotice(plan.notice)
        return
      }
      handledDropTokenRef.current = state.token
      if (wasLocked === 'grid') {
        setNotice('已停留 0.3 秒并让位（松手确认；同尺寸卡中心为叠放）')
      } else {
        setNotice('未停留满 0.3 秒：动作已取消，卡片回到原位')
      }
      queueMicrotask(captureLayout)
    },
    [captureLayout, cleanupGate, gridRef, persistStacks, setNotice, stacksDataRef, tabId, writeAllLayout],
  )

  const finishResize = useCallback(() => {
    const grid = gridRef.current?.getGrid()
    if (!grid) return
    const items = capturePanelGrid(grid.engine.nodes, grid.getColumn())
    writeLayout([...items, ...savedItemsRef.current.filter((old) => !items.some((item) => item.id === old.id))])
    const allItems = [...items, ...savedItemsRef.current.filter((old) => !items.some((item) => item.id === old.id))]
    const next = cleanStacksWithLayout(stacksDataRef.current?.stacks ?? [], allItems)
    if (JSON.stringify(next) !== JSON.stringify(stacksDataRef.current?.stacks ?? [])) persistStacks(next, allItems)
  }, [cleanStacksWithLayout, gridRef, persistStacks, stacksDataRef, writeLayout])

  return { pickDragStart, pickDrop, finishResize, captureLayout }
}
