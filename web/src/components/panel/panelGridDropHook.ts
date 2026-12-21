/**
 * 面板网格拖放 / 缩放提交的副作用 hook：接入 GridStack 原生拖动事件与持久化。
 * 拖动期间让位完全由 GridStack 实时排版；这里只在指针命中叠放区时点亮临时叠放预览，
 * 松手后用同一个纯判定一次性提交叠放表或保存原生最终布局。
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react'
import type { GridStackHandle } from 'gridstack/dist/react'
import type { PanelCardDto } from '../../bridge/types'
import type { PanelGridItem } from './panelGrid'
import { buildGridWidgets, capturePanelGrid, PANEL_GRID_ROW_HEIGHT } from './panelGrid'
import { beginDrop, captureDropItems, previewStackDropPoint, resolveDrop, type DropState } from './panelGridDropSession'
import { gridItemBoxPx } from './panelGridDrop'
import { editVisibleCards, type PanelStack as StackRecord } from './panelStackModel'

function toDisplayLayout(layout: readonly PanelGridItem[], visible: readonly PanelCardDto[]): { id: string; x: number; y: number; w: number; h: number }[] {
  const shown = new Set(visible.map((card) => card.cardId))
  return layout.filter((item) => shown.has(item.id)).map((item) => ({ id: item.id, x: item.x, y: item.y, w: item.w, h: item.h }))
}

const PREVIEW_VARS = ['--lb-stack-left', '--lb-stack-top', '--lb-stack-width', '--lb-stack-height'] as const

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
  const previewTargetRef = useRef<HTMLElement | null>(null)
  const previewKeyRef = useRef('')
  const previewCleanupRef = useRef<(() => void) | null>(null)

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
    previewKeyRef.current = ''
  }, [gridRef])

  /** 只移除自建的监听/DOM 类，不改 GridStack 的拖动状态或节点几何。 */
  const cleanupPreview = useCallback(() => {
    const cleanup = previewCleanupRef.current
    previewCleanupRef.current = null
    cleanup?.()
    clearPreview()
  }, [clearPreview])

  useEffect(() => () => cleanupPreview(), [cleanupPreview, tabId])
  useEffect(() => {
    if (!editing) cleanupPreview()
  }, [cleanupPreview, editing])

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
    const all: PanelGridItem[] = captured.map((item) => ({ ...item }))
    const known = new Set(captured.map((item) => item.id))
    for (const old of savedItemsRef.current) {
      if (!known.has(old.id)) all.push({ ...old })
    }
    return all
  }, [])
  const writeAllLayout = useCallback((captured: readonly PanelGridItem[]) => writeLayout(captureAllLayout(captured)), [captureAllLayout, writeLayout])

  /** 按当前指针实时预测叠放候选并调整临时预览层；不调用 GridStack 内部排版方法、不写盘。 */
  const refreshPreview = useCallback((state: DropState, point: { x: number; y: number } | null) => {
    const grid = gridRef.current?.getGrid()
    if (!grid || !point) {
      clearPreview()
      return
    }
    const preview = previewStackDropPoint({
      state,
      point,
      grid: {
        engine: grid.engine,
        getColumn: () => grid.getColumn(),
        cellWidth: () => grid.cellWidth(),
        el: grid.el,
      },
      stacks: stacksDataRef.current?.stacks ?? [],
    })
    if (!preview) {
      clearPreview()
      return
    }
    const key = `${preview.targetId}:${preview.total}`
    const targetEl = grid.getGridItems().find((el) => el.gridstackNode?.id === preview.targetId)
    const original = state.restoreItems.find((item) => item.id === preview.targetId)
    if (!targetEl || !original) {
      clearPreview()
      return
    }
    if (previewTargetRef.current !== targetEl) {
      previewTargetRef.current?.classList.remove('lb-gs-stack-preview-target')
      targetEl.classList.add('lb-gs-stack-preview-target')
      previewTargetRef.current = targetEl
    }
    if (previewKeyRef.current === key) return
    previewKeyRef.current = key
    const rect = grid.el.getBoundingClientRect()
    const box = gridItemBoxPx(original, rect, grid.cellWidth(), PANEL_GRID_ROW_HEIGHT, Math.max(1, grid.getColumn()))
    if (!box) {
      clearPreview()
      return
    }
    grid.el.classList.add('lb-gs-stack-preview')
    grid.el.dataset.lbStackLabel = `松手叠成 ${preview.total} 张`
    grid.el.style.setProperty('--lb-stack-left', `${box.left - rect.left}px`)
    grid.el.style.setProperty('--lb-stack-top', `${box.top - rect.top}px`)
    grid.el.style.setProperty('--lb-stack-width', `${box.width}px`)
    grid.el.style.setProperty('--lb-stack-height', `${box.height}px`)
  }, [clearPreview, gridRef, stacksDataRef])

  const pickDragStart = useCallback(
    (event: Event) => {
      const grid = gridRef.current?.getGrid()
      if (!grid || dropStateRef.current) return
      cleanupPreview()
      const dragged = (event as Event & { target?: { gridstackNode?: { id?: string } } }).target?.gridstackNode?.id ?? ''
      if (!dragged) return
      const active = captureDropItems(grid)
      const activeIds = new Set(active.map((item) => item.id))
      const all = [...active, ...savedItemsRef.current.filter((item) => !activeIds.has(item.id))]
      const next = beginDrop(dragged, all, dropTokenRef.current)
      setNotice('正在拖动…松手落到目标位置；同尺寸卡片中心可叠放')
      dropTokenRef.current = next.token
      dropStateRef.current = next
      // 标准 GridStack 拖动：浮卡与让位由库实时处理。只旁听指针，按拖动前卡框判断是否出现叠放预览。
      let lastPoint: { x: number; y: number } | null = null
      const onPointerMove = (e: PointerEvent) => {
        if (dropStateRef.current !== next) return
        lastPoint = { x: e.clientX, y: e.clientY }
        refreshPreview(next, lastPoint)
      }
      const onScroll = () => {
        if (dropStateRef.current === next) refreshPreview(next, lastPoint)
      }
      window.addEventListener('pointermove', onPointerMove, { capture: true, passive: true })
      window.addEventListener('scroll', onScroll, { capture: true, passive: true })
      previewCleanupRef.current = () => {
        window.removeEventListener('pointermove', onPointerMove, true)
        window.removeEventListener('scroll', onScroll, true)
        previewKeyRef.current = ''
      }
    },
    [cleanupPreview, gridRef, refreshPreview, setNotice],
  )

  /**
   * 松手即落定（不再等任何计时/锁定）：
   * - 与预览共用 resolveDrop：指针若在有效同尺寸中心 → 用拖动前快照把卡片合入叠组；
   * - 否则提交 GridStack 已实时展示的原生最终布局；
   * - 取消/中断由 GridStack 自行恢复，不写盘。
   */
  const pickDrop = useCallback(
    (event: Event) => {
      const grid = gridRef.current?.getGrid()
      const state = dropStateRef.current
      dropStateRef.current = null
      cleanupPreview()
      if (!grid || !state) return
      if (state.token <= handledDropTokenRef.current) return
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
      handledDropTokenRef.current = state.token
      if (plan.kind === 'stack') {
        const nextVisible = editVisibleCards(allCards, plan.stacks)
        grid.load(buildGridWidgets(nextVisible, toDisplayLayout(plan.restoreItems, nextVisible), grid.getColumn(), tabId), false)
        writeAllLayout(plan.restoreItems)
        persistStacks(plan.stacks, plan.restoreItems)
        setNotice(plan.notice)
        return
      }
      // 空白格/边缘等不走叠放：GridStack 已经把让位实时画好，直接保存它的最终原生布局。
      setNotice(plan.kind === 'normal' ? plan.notice : '已放到新位置；拖到同尺寸卡片中心可叠放')
      queueMicrotask(captureLayout)
    },
    [captureLayout, cleanupPreview, gridRef, persistStacks, setNotice, stacksDataRef, tabId, writeAllLayout],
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
