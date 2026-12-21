/** 面板网格内叠放（海报墙）：settings 读取/清理/持久化、可见卡片过滤与 PanelStackContext 值。 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { GridStackHandle } from 'gridstack/dist/react'
import { bridge } from '../../bridge'
import type { PanelCardDto } from '../../bridge/types'
import type { PanelGridItem } from './panelGrid'
import { mergeSavedSizes, sizesFromGridNodes } from './panelGridDrop'
import type { PanelStackValue } from './panelContext'
import {
  normalizeStacks,
  panelStackStorageKey,
  parsePanelStacks,
  removeCardFromStacks,
  serializePanelStacks,
  visibleStackCards,
  shouldShowStandaloneCard,
  type PanelStack as StackRecord,
} from './panelStackModel'

/**
 * 叠放表（`web.panel.stack.{tabId}`）状态：
 * - 成员数不足 2、卡片停用/删除、卡片尺寸不再相同时自动清理并写回；
 * - 与布局尺寸不同源：布局 `web.panel.grid.{tabId}` 的 x/y/w/h 不被叠放修改；
 * - `visible` 非编辑态把已叠非锚点卡隐藏（由锚点格的 PanelStack 显示整叠，编辑态全显示）。
 */
export function usePanelStackState({
  tabId,
  cards,
  editing,
  gridItems,
  gridRef,
  onError,
  openStackDialog,
}: {
  tabId: string
  cards: PanelCardDto[]
  editing: boolean
  gridItems: PanelGridItem[] | null
  gridRef: RefObject<GridStackHandle | null>
  onError: (message: string) => void
  openStackDialog?: (cardId: string) => void
}) {
  const [stacks, setStacks] = useState<StackRecord[]>([])
  const stackKey = panelStackStorageKey(tabId)
  const openDialogRef = useRef(openStackDialog)
  openDialogRef.current = openStackDialog
  const dataRef = useRef<{ stacks: StackRecord[]; saved: string }>({ stacks: [], saved: '' })
  dataRef.current.stacks = stacks
  dataRef.current.saved = dataRef.current.saved || serializePanelStacks(stacks)

  useEffect(() => {
    let cancelled = false
    const read = async () => {
      try {
        const raw = await bridge.call('settings.get', { key: stackKey })
        if (cancelled) return
        const next = parsePanelStacks(typeof raw === 'string' ? raw : null)
        dataRef.current.saved = serializePanelStacks(next)
        setStacks(next)
      } catch {
        if (!cancelled) setStacks([])
      }
    }
    void read()
    window.addEventListener('lb:sync-applied', read)
    return () => {
      cancelled = true
      window.removeEventListener('lb:sync-applied', read)
    }
  }, [stackKey])

  /** 清洗叠放表：尺寸来自当前网格节点（折回 12 列）∪ 上次保存布局里的隐藏成员；仅启用卡有效。 */
  const cleanStacks = useCallback(
    (raw: StackRecord[], layoutOverride?: readonly PanelGridItem[]): StackRecord[] => {
      const grid = gridRef.current?.getGrid()
      if (!grid) return raw
      const valid = new Set(cards.filter((card) => card.enabled).map((card) => card.cardId))
      const base = sizesFromGridNodes(grid.engine.nodes, grid.getColumn())
      return normalizeStacks(raw, mergeSavedSizes(base, layoutOverride ?? gridItems), valid)
    },
    [cards, gridItems, gridRef],
  )

  const persistStacks = useCallback(
    (raw: StackRecord[], layout?: readonly PanelGridItem[]): StackRecord[] => {
      // 拖放/拆叠刚刚提交的布局包含隐藏成员尺寸；必须用它清洗，不能拿上一次（只含锚点）的旧gridItems误删。
      const next = cleanStacks(raw, layout)
      const serialized = serializePanelStacks(next)
      setStacks(next)
      dataRef.current.stacks = next
      if (serialized !== dataRef.current.saved) {
        dataRef.current.saved = serialized
        void bridge.call('settings.set', { key: stackKey, value: serialized }).catch(() => onError('保存叠放布局失败'))
      }
      return next
    },
    [cleanStacks, onError, stackKey],
  )

  // 卡片删除/停用/改尺寸后清理失效叠（没变化不写）
  useEffect(() => {
    if (!editing && stacks.length > 0) {
      const next = cleanStacks(dataRef.current.stacks)
      if (JSON.stringify(next) !== JSON.stringify(stacks)) persistStacks(next)
    }
  }, [cards, editing, cleanStacks, persistStacks, stacks])

  /** 尺寸变化（resizestop）后用捕获后的新布局尺寸清理：不同尺寸成员退出，同尺寸保留。 */
  const cleanStacksWithLayout = useCallback(
    (raw: StackRecord[], layout: readonly { id: string; w: number; h: number }[]): StackRecord[] => {
      const sizes = new Map<string, { cardId: string; w: number; h: number }>()
      for (const item of layout) sizes.set(item.id, { cardId: item.id, w: item.w, h: item.h })
      const valid = new Set(cards.filter((card) => card.enabled).map((card) => card.cardId))
      return normalizeStacks(raw, sizes, valid)
    },
    [cards],
  )

  const stacksRef = dataRef
  const contextValue = useMemo<PanelStackValue>(() => {
    const enabledCards = cards.filter((card) => card.enabled)
    const view = visibleStackCards(enabledCards, stacks)
    return {
      stacks,
      members: view.members,
      detach: (cardId: string) => {
        const grid = gridRef.current?.getGrid()
        if (!grid) return
        // 仅锚点及非叠卡在可见引擎 nodes；隐藏的叠成员尺寸要从保存布局补全，不能因看不见而拒绝移出。
        const base = new Map(sizesFromGridNodes(grid.engine.nodes, grid.getColumn()))
        for (const item of gridItems ?? []) {
          if (!base.has(item.id)) base.set(item.id, { cardId: item.id, w: item.w, h: item.h })
        }
        if (!dataRef.current.stacks.some((stack) => stack.cards.includes(cardId))) return
        if (!base.has(cardId)) return
        persistStacks(removeCardFromStacks(dataRef.current.stacks, cardId, base))
      },
      openStack: (cardId: string) => openDialogRef.current?.(cardId),
    }
  }, [cards, gridItems, gridRef, persistStacks, stacks])

  // 编辑态与非编辑态：叠内的非锚点成员不单独成格，由锚点格的 PanelStack 渲染整叠
  const visible = useMemo(() => {
    const enabled = new Set(cards.filter((card) => card.enabled).map((card) => card.cardId))
    return cards.filter((card) => shouldShowStandaloneCard(card.cardId, editing, enabled, stacks))
  }, [cards, editing, stacks])

  return { stacks, visible, contextValue, persistStacks, cleanStacksWithLayout, stacksDataRef: stacksRef }
}
