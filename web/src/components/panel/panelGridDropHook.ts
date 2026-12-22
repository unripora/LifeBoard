/**
 * 面板网格拖放 / 缩放提交的副作用 hook：只负责把 GridStack 事件接入持久化与叠表，
 * 纯决策计算留在 panelGridDropSession.ts。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { GridStackHandle } from 'gridstack/dist/react'
import type { PanelCardDto } from '../../bridge/types'
import type { PanelGridItem } from './panelGrid'
import { buildGridWidgets, capturePanelGrid, PANEL_GRID_ROW_HEIGHT } from './panelGrid'
import { beginDrop, captureDropItems, previewStackForTarget, resolveDrop, type DropState } from './panelGridDropSession'
import type { GridStack } from 'gridstack'
import { editVisibleCards, insertCardIntoStack, type PanelStack as StackRecord } from './panelStackModel'
import { HoverDwell } from './panelGridDwell'
import { attachGridDwellGate } from './panelGridDwellGate'
import { findStackInsertSlot, sizesFromGridNodes, mergeSavedSizes, resolveFreePlacement } from './panelGridDrop'

const PREVIEW_VARS = ['--lb-stack-left', '--lb-stack-top', '--lb-stack-width', '--lb-stack-height', '--lb-gap-x', '--lb-gap-y'] as const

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
  const insertSlotRef = useRef<{ id: string; index: number; baseCardId: string } | null>(null)
  const completedRef = useRef<{ state: DropState; plan: ReturnType<typeof resolveDrop> } | null>(null)
  const pointRef = useRef<{ x: number; y: number } | null>(null)
  const pointCleanupRef = useRef<(() => void) | null>(null)
  const gapPlanRef = useRef<{ state: DropState; plan: NonNullable<ReturnType<typeof resolveFreePlacement>>; stacks: StackRecord[]; items: PanelGridItem[] } | null>(null)
  const nextGapRef = useRef<{ layout: PanelGridItem[]; stacks: StackRecord[] } | null>(null)
  const [gapRevision, setGapRevision] = useState(0)

  const clearPreview = useCallback(() => {
    const grid = gridRef.current?.getGrid()
    if (previewTargetRef.current) previewTargetRef.current.classList.remove('lb-gs-stack-preview-target')
    if (grid) {
      for (const el of grid.el.querySelectorAll<HTMLElement>('.lb-gs-stack-preview-target')) {
        el.classList.remove('lb-gs-stack-preview-target')
      }
      grid.el.classList.remove('lb-gs-stack-preview', 'lb-gs-gap-preview')
      delete grid.el.dataset.lbStackLabel
      for (const name of PREVIEW_VARS) grid.el.style.removeProperty(name)
    }
    previewTargetRef.current = null
    grid?.el.classList.remove('lb-gs-stack-preview-slot')
    insertSlotRef.current = null
  }, [gridRef])

  const cleanupGate = useCallback(() => {
    const gate = gateRef.current
    gateRef.current = null
    gate?.dispose()
    pointCleanupRef.current?.()
    pointCleanupRef.current = null
    completedRef.current = null
    pointRef.current = null
    gapPlanRef.current = null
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
      pointRef.current = null
      const pointListener = (e: PointerEvent) => {
        pointRef.current = { x: e.clientX, y: e.clientY }
      }
      window.addEventListener('pointermove', pointListener, { capture: true, passive: true })
      pointCleanupRef.current = () => window.removeEventListener('pointermove', pointListener, true)
      gateRef.current = attachGridDwellGate(grid as unknown as Parameters<typeof attachGridDwellGate>[0], node, dwell, {
        onStackPreview: (targetId) => {
          insertSlotRef.current = null
          grid.el.classList.remove('lb-gs-stack-preview-slot')
          clearPreview()
          const target = grid.getGridItems().find((el) => el.gridstackNode?.id === targetId)
          if (target) {
            // 新落点的叠放卡中心（位于已有叠组内部）直接提交到该组顶，不算边槽。
            insertSlotRef.current = null
            grid.el.classList.remove('lb-gs-stack-preview-slot')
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
        onPreviewClear: clearPreview,
        onGridAzul: () => {
          const p = pointRef.current
          const gap = p ? resolveGapPlan(grid, next, p.x, p.y) : null
          const group = gap?.plan.slot.stackId ? gap.stacks.find((it) => it.id === gap.plan.slot.stackId) : null
          if (gap) {
            clearPreview()
            insertSlotRef.current = null
            gapPlanRef.current = gap
            const rect = grid.el.getBoundingClientRect()
            const ratio = Math.max(1, grid.getColumn()) / 12
            const cellW = grid.cellWidth()
            const pos = (id: string | null) => {
              const it = gap.items.find((i) => i.id === id)
              return it ? { left: rect.left + it.x * ratio * cellW, top: rect.top + it.y * PANEL_GRID_ROW_HEIGHT, w: it.w * ratio * cellW, h: it.h * PANEL_GRID_ROW_HEIGHT } : null
            }
            const after = pos(gap.plan.slot.afterId)
            const before = pos(gap.plan.slot.beforeId)
            const moved = pos(next.dragged)
            // 橙色块画在被拖卡插入后的实际格；不把前面的卡提前，不让前面的卡向下让。
            if (moved) {
              grid.el.style.setProperty('--lb-stack-left', `${moved.left - rect.left}px`)
              grid.el.style.setProperty('--lb-stack-top', `${moved.top - rect.top}px`)
              grid.el.style.setProperty('--lb-stack-width', `${moved.w}px`)
              grid.el.style.setProperty('--lb-stack-height', `${moved.h}px`)
              grid.el.classList.add('lb-gs-stack-preview', 'lb-gs-stack-preview-slot', 'lb-gs-gap-preview')
              const gapPoint = after && before
                ? { x: (after.left + after.w + before.left) / 2, y: (after.top + after.h + before.top) / 2 }
                : before ? { x: before.left, y: before.top } : after ? { x: after.left, y: after.top + after.h } : { x: rect.left, y: rect.top }
              grid.el.style.setProperty('--lb-gap-x', `${gapPoint.x - rect.left}px`)
              grid.el.style.setProperty('--lb-gap-y', `${gapPoint.y - rect.top}px`)
              grid.el.dataset.lbStackLabel = group ? `松手插入叠组 · ${gap.plan.slot.stackEnd === 'top' ? '顶部' : '底部'}` : '松手插入此处'
              const targetId = group ? group.baseCardId : gap.plan.slot.beforeId ?? gap.plan.slot.afterId
              const target = targetId ? grid.getGridItems().find((el) => el.gridstackNode?.id === targetId) : null
              if (target) {
                target.classList.add('lb-gs-stack-preview-target')
                previewTargetRef.current = target
              }
            }
            setNotice(group ? `已停留 0.3 秒：插入叠组${gap.plan.slot.stackEnd === 'top' ? '顶部' : '底部'}（${group.cards.length} 张），松手确认` : `已停留 0.3 秒：插入指定间隙（${gap.plan.slot.axis === 'y' ? '上下' : '左右'}），松手确认`)
            // 间隙预览只画插入后的新格。此时不能执行原生 moveNodeCheck，否则GridStack
            // 会把相邻的前卡(1)按碰撞推走，停住300ms后实际变成3在最上。
            return false
          }
          gapPlanRef.current = null
          const currentSlot = p ? resolveInsertSlot(grid, next, p.x, p.y) : null
          if (currentSlot) {
            clearPreview()
            insertSlotRef.current = { id: currentSlot.id, index: currentSlot.index, baseCardId: currentSlot.id.split(':')[0] }
            const target = grid.getGridItems().find((el) => el.gridstackNode?.id === insertSlotRef.current?.baseCardId)
            if (target) {
              const gridRect = grid.el.getBoundingClientRect()
              const tr = target.getBoundingClientRect()
              target.classList.add('lb-gs-stack-preview-target')
              grid.el.classList.add('lb-gs-stack-preview', 'lb-gs-stack-preview-slot')
              grid.el.dataset.lbStackLabel = `松手插入叠组 · ${currentSlot.index === 0 ? '顶部' : '底部'}`
              grid.el.style.setProperty('--lb-stack-left', `${tr.left - gridRect.left}px`)
              grid.el.style.setProperty('--lb-stack-top', `${tr.top - gridRect.top}px`)
              grid.el.style.setProperty('--lb-stack-width', `${tr.width}px`)
              grid.el.style.setProperty('--lb-stack-height', `${tr.height}px`)
              previewTargetRef.current = target
            }
            setNotice(`已停留 0.3 秒：原位预览插入叠组${currentSlot.index === 0 ? '顶部' : '底部'}，松手确认`)
          } else {
            setNotice('已停留 0.3 秒：卡片让位，可松手确认；同尺寸卡中心为叠放')
          }
        },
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
          // 自由间隙预览不是只靠原生节点，还画了橙色目标格/提示文字；撤回旧落点时一并清掉，
          // 避免移开后旧橙块仍盖在卡片上，或稍后误提交已放弃的间隙计划。
          clearPreview()
          gapPlanRef.current = null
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

  /** 锁定让位后卡在已有叠组边槽：预览与提交都按合成器期望的原位/插入后成员顺序。 */
  /** 按拖动前原布局解出自由排列的精确间隙/叠组插入；结果包含将保存的完整布局与叠表，不提前落盘。 */
  const resolveGapPlan = useCallback((grid: GridStack, state: DropState, x: number, y: number) => {
    const raw = resolveFreePlacement({
      items: state.restoreItems,
      dragged: state.dragged,
      stacks: stacksDataRef.current?.stacks ?? [],
      gridRect: grid.el.getBoundingClientRect(),
      cellW: grid.cellWidth(),
      cellH: PANEL_GRID_ROW_HEIGHT,
      columns: Math.max(1, grid.getColumn()),
      point: { x, y },
      slop: 36,
    })
    if (!raw) return null
    const stacks = stacksDataRef.current?.stacks ?? []
    let nextStacks: StackRecord[] = stacks
    if (raw.slot.stackId && raw.slot.stackBaseId && raw.slot.stackEnd) {
      const columns = Math.max(1, grid.getColumn())
      const sizes = mergeSavedSizes(sizesFromGridNodes(grid.engine.nodes, columns), state.restoreItems)
      const group = stacks.find((item) => item.id === raw.slot.stackId)
      if (!group) return null
      const inserted = insertCardIntoStack(stacks, sizes, state.dragged, raw.slot.stackBaseId, raw.slot.stackEnd === 'top' ? 0 : group.cards.length)
      if (!inserted.ok) return null
      nextStacks = inserted.stacks
    }
    const occupied = new Set(editVisibleCards(allCards, nextStacks).map((card) => card.cardId))
    const moved = raw.items.map((item) => ({ ...item }))
    // 被正常占位的卡用新几何；叠组隐藏成员绝不能被求解器占位后丢坐标。
    const items: PanelGridItem[] = moved.map((item) => occupied.has(item.id) ? item : captureAllLayout(moved).find((old) => old.id === item.id) ?? item)
    return { state, plan: raw, stacks: nextStacks, items }
  }, [allCards, captureAllLayout, stacksDataRef])

  const resolveInsertSlot = useCallback((grid: GridStack, state: DropState, x: number, y: number) => {
    const slot = findStackInsertSlot(
      state.restoreItems,
      state.dragged,
      stacksDataRef.current?.stacks ?? [],
      grid.el.getBoundingClientRect(),
      grid.cellWidth(),
      PANEL_GRID_ROW_HEIGHT,
      Math.max(1, grid.getColumn()),
      { x, y },
    )
    return slot
  }, [stacksDataRef])

  /**
   * 松手是确认动作：锁定原位叠放时提交当前预测，让位后可落入已有叠组边槽插入；
   * 没有锁定预览的动作取消并恢复布局，不提前写盘。
   */
  const pickDrop = useCallback(
    (event: Event) => {
      const grid = gridRef.current?.getGrid()
      const state = dropStateRef.current
      const dwell = dwellRef.current
      const slot = insertSlotRef.current
      const gap = gapPlanRef.current
      // cleanupGate 会释放并清空这次拖动的 dwell；必须先把锁定结果取出来，再决定提交还是取消。
      // slot 也要在 cleanupGate 清 preview 之前拷贝，否则叠组边槽插入永远被当成未锁定取消。
      const wasLocked = dwell?.lockedKind() ?? null
      // 原生合成 mouseup 的 changedTouches/touches 可能为空，不能只靠松手事件反推坐标。
      // 叠放预览已锁时用最后一次真实 pointer 坐标（与预览同源）生成提交计划，防止松手被判 noop 后丢失叠组。
      const releasePoint = pointRef.current
      const releaseEvent = releasePoint
        ? ({ changedTouches: [{ clientX: releasePoint.x, clientY: releasePoint.y }] } as unknown as Event)
        : event
      dropStateRef.current = null
      cleanupGate()
      if (!grid || !state) return
      if (wasLocked === 'grid' && gap && gap.state === state) {
        const committed = gap.items.map((item) => ({ ...item }))
        handledDropTokenRef.current = state.token
        const group = gap.plan.slot.stackId ? gap.stacks.find((it) => it.id === gap.plan.slot.stackId) : null
        setNotice(group ? `已插入叠组${gap.plan.slot.stackEnd === 'top' ? '顶部' : '底部'}（${group.cards.length} 张），前面的卡保持原位` : '已插入到指定间隙，前面的卡保持原位')
        // dragstop期间只缓存已确认计划并同步持久化，不操作正被原生拖拽句柄持有的DOM。
        // 下一轮渲染用同一份计划替换受控网格，由页面在新的原生实例完成拖拽收尾后应用既定几何。
        nextGapRef.current = { layout: committed, stacks: gap.stacks }
        writeAllLayout(committed)
        persistStacks(gap.stacks, committed)
        // GridStack 在 dragstop 回调之后仍收尾原网格（恢复被拖元素/读取布局），这里只排期；
        // 等原生收尾和同轮回调全部结束后，切换受控key由React用确认计划整体重建，DOM不会走回312。
        window.setTimeout(() => setGapRevision(value => value + 1), 0)
        return
      }
      // 只有本次确实提交（叠组/叠放/已锁让位）才记 token；未锁定抬手是取消，不能提前标记，
      // 否则把取消误当已处理，真正的锁定提交反而会被 token 判断过滤掉。
      if (wasLocked === 'grid' && slot) {
        const stacks = stacksDataRef.current?.stacks ?? []
        const columns = Math.max(1, grid.getColumn())
        const sizes = mergeSavedSizes(sizesFromGridNodes(grid.engine.nodes, columns), state.restoreItems)
        handledDropTokenRef.current = state.token
        const inserted = insertCardIntoStack(stacks, sizes, state.dragged, slot.baseCardId, slot.index)
        if (inserted.ok) {
          const nextVisible = editVisibleCards(allCards, inserted.stacks)
          grid.load(buildGridWidgets(nextVisible, toDisplayLayout(state.restoreItems, nextVisible), grid.getColumn(), tabId), false)
          writeAllLayout(state.restoreItems)
          persistStacks(inserted.stacks, state.restoreItems)
          setNotice(`已插入叠组（${slot.index === 0 ? '顶部' : '底部'}），当前 ${inserted.stacks.find((s) => s.cards.includes(slot.baseCardId))?.cards.length ?? slot.index + 2} 张`)
        }
        return
      }
      if (wasLocked === 'stack' || wasLocked === 'grid') {
        const plan = completedRef.current?.state === state ? completedRef.current.plan : resolveDrop({
          state,
          event: releaseEvent,
          grid: {
            engine: grid.engine,
            getColumn: () => grid.getColumn(),
            cellWidth: () => grid.cellWidth(),
            el: grid.el,
          },
          stacks: stacksDataRef.current?.stacks ?? [],
          handledToken: handledDropTokenRef.current,
        })
        if (plan.kind === 'stack') {
        handledDropTokenRef.current = state.token
        completedRef.current = { state, plan }
        const nextVisible = editVisibleCards(allCards, plan.stacks)
        grid.load(buildGridWidgets(nextVisible, toDisplayLayout(plan.restoreItems, nextVisible), grid.getColumn(), tabId), false)
        writeAllLayout(plan.restoreItems)
        persistStacks(plan.stacks, plan.restoreItems)
        setNotice(plan.notice)
        return
        }
      }
      if (wasLocked === 'grid') {
        handledDropTokenRef.current = state.token
        setNotice('已停留 0.3 秒并让位（松手确认；同尺寸卡中心为叠放）')
      } else {
        setNotice('未停留满 0.3 秒：动作已取消，卡片回到原位')
      }
      queueMicrotask(captureLayout)
    },
    [allCards, captureLayout, cleanupGate, gridRef, persistStacks, setNotice, stacksDataRef, tabId, writeAllLayout],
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

  return { pickDragStart, pickDrop, finishResize, captureLayout, gapRevision, gapLayout: nextGapRef.current?.layout ?? null }
}
