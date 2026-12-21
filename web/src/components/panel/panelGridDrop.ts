/** 网格编辑的视图辅助：尺寸映射、命中/拖放卡框、命中点 → 目标卡。纯函数便于独立测试。 */
import { PANEL_GRID_MARGIN } from './panelGrid'
import { dropZoneAt, type DropZone, type StackCardSize } from './panelStackModel'

/** 一次网格拖动开始时的布局快照（保存到 dragstop 用来还原叠放落点的布局）。 */
export interface GridDragState {
  dragged: string
  restoreItems: { id: string; x: number; y: number; w: number; h: number }[]
  token: number
}

/** GridStack 当前节点 → 12 列基准的尺寸表（列数缩放折回：4 列屏 1 格=12 列基准 3 格）。 */
export function sizesFromGridNodes(
  nodes: readonly { id?: unknown; w?: number; h?: number }[],
  columns: number,
): Map<string, StackCardSize> {
  const out = new Map<string, StackCardSize>()
  const cols = Math.max(1, columns)
  for (const node of nodes) {
    if (typeof node.id !== 'string') continue
    const w = Math.max(1, Math.min(12, Math.round(((node.w ?? 1) * 12) / cols)))
    const h = Math.max(1, Math.round(node.h ?? 1))
    out.set(node.id, { cardId: node.id, w, h })
  }
  return out
}

/** 增加已保存布局里那些当前没在屏幕上的成员的尺寸（隐藏的叠内成员不在 grid.engine.nodes 里）。 */
export function mergeSavedSizes(
  base: Map<string, StackCardSize>,
  items: readonly { id: string; w: number; h: number }[] | null | undefined,
): Map<string, StackCardSize> {
  const out = new Map(base)
  for (const item of items ?? []) {
    if (!out.has(item.id)) out.set(item.id, { cardId: item.id, w: Math.max(1, item.w), h: Math.max(1, item.h) })
  }
  return out
}

/** 网格布局原始卡框（像素）：容器起点 + 12 列布局按当前列数折算（GridStack margin 半值内缩）。 */
export function gridItemBoxPx(
  item: { id: string; x: number; y: number; w: number; h: number },
  gridRect: { left: number; top: number },
  cellW: number,
  rowH: number,
  columns: number,
): { left: number; top: number; width: number; height: number } | null {
  const ratio = columns / 12
  const width = item.w * ratio * cellW - PANEL_GRID_MARGIN
  const height = item.h * rowH - PANEL_GRID_MARGIN
  if (width <= 0 || height <= 0) return null
  return {
    left: gridRect.left + item.x * ratio * cellW + PANEL_GRID_MARGIN / 2,
    top: gridRect.top + item.y * rowH + PANEL_GRID_MARGIN / 2,
    width,
    height,
  }
}

/**
 * 松手后的最终落点目标：按**拖动前其他卡的原布局框**判定。
 * 拖动中 GridStack 的临时/预览换位（被拖卡会取代落点卡）不是判定基准，否则拖到另一张卡中心时
 * 原卡已经被挤走，只找到被拖卡自己，永远无法得到 onto。
 * - 落点在该卡内 60%×60% 中心区 → onto（叠放；另要求同尺寸）；
 * - 中心区外的内 20% 缘带、或框外 40px 吸附带 → above/below/left/right（正常换位/挤位）；
 * - 多个重框取离落点中心最近的；都不命中 → null（保留 GridStack 当前位置）。
 */
export function findDropTarget(
  items: readonly { id: string; x: number; y: number; w: number; h: number }[],
  dragged: string,
  gridRect: { left: number; top: number },
  cellW: number,
  rowH: number,
  columns: number,
  point: { x: number; y: number },
): { id: string; zone: DropZone } | null {
  return findTargetOnCards(items, dragged, gridRect, cellW, rowH, columns, point)
}

export interface StackInsertSlot {
  id: string
  /** 插入已有叠组的第几个成员位置；0 = 新顶卡，length = 新底卡。 */
  index: number
}

/**
 * 停在已有叠组与原卡之间的落点意图：
 * - 以拖动前完整原布局判断，pointer 贴近叠组锚点格的内边/外缘都能看到独立插入槽；
 * - 返回 top / bottom（纵向边）或 left / right（横向边），不是把整组当成目标 onto；
 * - 目标必须是可见的同尺寸叠组；拖入卡若自身也是被拖的组的顶卡，移动只涉及这一张。
 */
export function findStackInsertSlot(
  items: readonly { id: string; x: number; y: number; w: number; h: number }[],
  dragged: string,
  stacks: readonly { cards: readonly string[]; baseCardId: string }[],
  gridRect: { left: number; top: number },
  cellW: number,
  rowH: number,
  columns: number,
  point: { x: number; y: number },
): StackInsertSlot | null {
  const self = items.find((item) => item.id === dragged)
  if (!self) return null
  let best: (StackInsertSlot & { distance: number }) | null = null
  for (const stack of stacks) {
    if (!stack.cards.includes(stack.baseCardId) || stack.cards.length < 2 || stack.cards[0] === dragged) continue
    const anchor = items.find((item) => item.id === stack.baseCardId)
    if (!anchor || anchor.w !== self.w || anchor.h !== self.h) continue
    const box = gridItemBoxPx(anchor, gridRect, cellW, rowH, columns)
    if (!box) continue
    const x0 = box.left, x1 = box.left + box.width, y0 = box.top, y1 = box.top + box.height
    const reach = Math.max(32, Math.round(rowH * 2.4))
    if (point.x < x0 - reach || point.x > x1 + reach || point.y < y0 - reach || point.y > y1 + reach) continue
    const dLeft = Math.abs(point.x - x0)
    const dRight = Math.abs(point.x - x1)
    const dTop = Math.abs(point.y - y0)
    const dBottom = Math.abs(point.y - y1)
    const vertical = Math.min(dTop, dBottom) <= Math.min(dLeft, dRight, Math.max(20, Math.round(rowH * 1.7)))
    const onEdge = vertical ? dTop <= dBottom : dLeft <= dRight
    const edgeDistance = vertical ? Math.min(dTop, dBottom) : Math.min(dLeft, dRight)
    const inside = point.x >= x0 && point.x <= x1 && point.y >= y0 && point.y <= y1
    // 边带是目标原框内先命中的区域（顶/底/左/右不超过60%的边带，含边框外缝隙）；
    // 中间60%中心才按叠到卡上处理，避免明明是边带却因为原中心判定先抢走。
    const inEdgeBand = inside && (
      point.x < x0 + box.width * 0.2 || point.x > x1 - box.width * 0.2 ||
      point.y < y0 + box.height * 0.2 || point.y > y1 - box.height * 0.2
    )
    if (!inEdgeBand && inside) continue
    if (!inside && edgeDistance > reach) continue
    const slot: StackInsertSlot = {
      id: `${stack.baseCardId}:${vertical ? (onEdge ? 'top' : 'bottom') : (onEdge ? 'left' : 'right')}`,
      index: onEdge ? 0 : stack.cards.length,
    }
    if (!best || edgeDistance < best.distance) best = { ...slot, distance: edgeDistance }
  }
  return best ? { id: best.id, index: best.index } : null
}

function findTargetOnCards(
  items: readonly { id: string; x: number; y: number; w: number; h: number }[],
  dragged: string,
  gridRect: { left: number; top: number },
  cellW: number,
  rowH: number,
  columns: number,
  point: { x: number; y: number },
): { id: string; zone: DropZone } | null {
  let best: { id: string; zone: DropZone; distance: number } | null = null
  for (const item of items) {
    if (item.id === dragged) continue
    const box = gridItemBoxPx(item, gridRect, cellW, rowH, columns)
    if (!box) continue
    const zone = dropZoneAt(box, point.x, point.y)
    if (!zone) continue
    const dx = (point.x - (box.left + box.width / 2)) / (box.width / 2)
    const dy = (point.y - (box.top + box.height / 2)) / (box.height / 2)
    const distance = Math.hypot(dx, dy)
    if (!best || distance < best.distance) best = { id: item.id, zone, distance }
  }
  return best ? { id: best.id, zone: best.zone } : null
}
