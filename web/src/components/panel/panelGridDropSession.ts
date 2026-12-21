/** 网格编辑里「拖到卡身上叠放」的会话状态：纯状态机（不含 React），事件绑定见 PanelGridEditControls.tsx。 */
import { PANEL_GRID_ROW_HEIGHT } from './panelGrid'
import { findDropTarget, mergeSavedSizes, sizesFromGridNodes } from './panelGridDrop'
import {
  dropCardOntoStack,
  pointerPoint,
  sameStackSize,
  type PanelStack as StackRecord,
} from './panelStackModel'

export type DropPlan =
  | { kind: 'noop' }
  | { kind: 'normal'; notice: string }
  | { kind: 'stack'; notice: string; restoreItems: { id: string; w: number; h: number; x: number; y: number }[]; stacks: StackRecord[] }

export interface DropState {
  dragged: string
  restoreItems: { id: string; x: number; y: number; w: number; h: number }[]
  token: number
}

/** 构造一次拖动开始时的快照（重复的 dragstart 由 caller 去重）。 */
export function beginDrop(dragged: string, items: readonly { id: string; x: number; y: number; w: number; h: number }[], previousToken: number): DropState {
  return {
    dragged,
    restoreItems: items.map((item) => ({ ...item })),
    token: previousToken + 1,
  }
}

/** 编辑态开始拖动前后 GridStack 节点快照 → 12 列布局（用于恢复叠放落点时的原布局）。 */
export function captureDropItems(
  grid: { engine: { nodes: readonly { id?: unknown; x?: number; y?: number; w?: number; h?: number }[] }; getColumn: () => number },
): { id: string; x: number; y: number; w: number; h: number }[] {
  const columns = Math.max(1, grid.getColumn())
  const ratio = 12 / columns
  const out: { id: string; x: number; y: number; w: number; h: number }[] = []
  for (const node of grid.engine.nodes) {
    if (typeof node.id !== 'string') continue
    out.push({
      id: node.id,
      x: Math.max(0, Math.round((node.x ?? 0) * ratio)),
      y: Math.max(0, Math.round(node.y ?? 0)),
      w: Math.max(1, Math.min(12, Math.round((node.w ?? 1) * ratio))),
      h: Math.max(1, Math.round(node.h ?? 1)),
    })
  }
  return out
}

/**
 * 一次拖动松手后的决策（纯 CPU，不再依赖 GridStack 对象）：
 * - 松手最终落点在拖动前布局其他卡的中心区（宽高内 60%）且同尺寸 → stack：拖入卡成顶卡，落点卡原格为锚点
 * - 松手最终落点在原目标卡边缘带（内 20%）或框外 40px → normal，按 GridStack 已排好的布局调换位置
 * - 不同尺寸即使落中心 → normal + 提示；不在任何卡附近 → noop（按拖动后的正常网格落位）
 */
export function resolveDrop(args: {
  state: DropState | null
  event: Event
  grid: {
    engine: { nodes: readonly { id?: unknown; w?: number; h?: number }[] }
    getColumn: () => number
    cellWidth: () => number
    el: { getBoundingClientRect: () => { left: number; top: number } }
    /** 按 GridStack 排好的当前最终布局（4→12列布局）；未给则只用原始布局命中 */
    getFinalLayout?: () => { id: string; x: number; y: number; w: number; h: number }[]
  }
  stacks: readonly StackRecord[]
  handledToken: number
  now?: () => string
}): DropPlan {
  const { state, event, grid, stacks, handledToken } = args
  if (!state) return { kind: 'noop' }
  if (state.token <= handledToken) return { kind: 'noop' }
  const point = pointerPoint(event)
  if (!point) return { kind: 'noop' }
  const dragged = state.dragged
  if (!dragged) return { kind: 'noop' }
  const columns = Math.max(1, grid.getColumn())
  // 可见网格中只有每叠锚点；其他隐藏成员的尺寸要从拖动前布局快照补全，否则并入已有堆时会把原成员清掉。
  const sizes = mergeSavedSizes(sizesFromGridNodes(grid.engine.nodes, columns), state.restoreItems)
  const draggedSize = sizes.get(dragged)
  if (!draggedSize) return { kind: 'noop' }
  // 最终落点位置（客户端坐标）相对**拖动前布局的其他卡框**判定：GridStack 预览过临时换位，
  // 被拖卡可能已移到 target 原格；用原卡框才能在中心区识别 target，中心且同尺寸才可确认叠放。
  const target = findDropTarget(state.restoreItems, dragged, grid.el.getBoundingClientRect(), grid.cellWidth(), PANEL_GRID_ROW_HEIGHT, columns, point)
  if (!target) return { kind: 'noop' }
  const targetSize = sizes.get(target.id)
  if (!targetSize) return { kind: 'noop' }
  const same = sameStackSize(draggedSize, targetSize)
  if (target.zone !== 'onto' || !same) {
    return {
      kind: 'normal',
      notice:
        target.zone === 'onto'
          ? `只有同样大小的卡片才能叠放（拖入 ${draggedSize.w}×${draggedSize.h}，目标 ${targetSize.w}×${targetSize.h}）`
          : '已按落点调换位置/顺序（拖到同尺寸卡片身上可叠放）',
    }
  }
  const created = dropCardOntoStack(stacks, sizes, dragged, target.id, (anchor, incoming) => `stack-${anchor}-${incoming}-${args.now?.() ?? `${Date.now().toString(36)}-${state.token}`}`)
  if (!created.ok) return { kind: 'normal', notice: '' }
  const mine = created.stacks.find((item) => item.cards.includes(dragged))
  return {
    kind: 'stack',
    notice: mine
      ? `已叠成 ${mine.cards.length} 张的卡堆（当前顶卡：刚拖入的这张）· 左右滑动或按 ‹ › 循环切换`
      : '已叠放：左右滑动或按 ‹ › 循环切换',
    restoreItems: state.restoreItems,
    stacks: created.stacks,
  }
}

/** 当前 GridStack 引擎节点 → 12 列基准的最终布局（松手后供落点盲区兜底，不改动布局）。 */
export function finalLayoutFromGrid(grid: {
  engine: { nodes: readonly { id?: unknown; x?: number; y?: number; w?: number; h?: number }[] }
  getColumn: () => number
}): { id: string; x: number; y: number; w: number; h: number }[] {
  const columns = Math.max(1, grid.getColumn())
  const ratio = 12 / columns
  return grid.engine.nodes.flatMap((node) =>
    typeof node.id === 'string'
      ? [{ id: node.id, x: Math.max(0, Math.round((node.x ?? 0) * ratio)), y: Math.max(0, Math.round(node.y ?? 0)), w: Math.max(1, Math.min(12, Math.round((node.w ?? 1) * ratio))), h: Math.max(1, Math.round(node.h ?? 1)) }]
      : [],
  )
}
