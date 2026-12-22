/** 网格编辑的视图辅助：尺寸映射、命中/拖放卡框、命中点 → 目标卡。纯函数便于独立测试。 */
import { PANEL_GRID_MARGIN } from './panelGrid'
import { dropZoneAt, STACK_CENTER_EDGE_RATIO, type DropZone, type StackCardSize } from './panelStackModel'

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
 * 在自由排列中按**卡片原位置**把一次拖动解释为明确的插入，而非把落点交给
 * GridStack 的覆盖碰撞来猜（后者能产生 3 把 1 往下推成 3 1 2）。
 * - 垂直间隙只认同一列有宽度交叠的相邻卡片；横向同理认同一行有高度交叠；
 * - 间隙中点/目标锚点上下边带都归为插入，不因相邻组多出一块阴影或后层而丢失间隙；
 * - 只在落点位于间隙两侧原框/中间空隙（含狭缝容差）时触发，卡片中心仍留给原位叠放。
 */
export interface PlacementSlot {
  id: string
  axis: 'y' | 'x'
  /** 紧邻所拖卡之前的卡片（插入后放在它后面）；null 表示插到该列/行首位。 */
  afterId: string | null
  /** 插入间隙的下一个网格项（用于显示插入槽，在已有同尺寸叠组上时可以是一个叠组锚点）。 */
  beforeId: string | null
  /** 若间隙后面紧邻已有同尺寸叠组，可插入其顶部/底部成员位置，而不是叠成单张卡。 */
  stackId: string | null
  stackBaseId: string | null
  /** 如已有组原先为 [1,2]，插到其首位作为新顶卡或末尾作为新底卡；新成员排在堆的相应端。 */
  stackEnd: 'top' | 'bottom' | null
  /*** 3拖到1与12之间：afterId=1, beforeId=该叠锚点；预览会画到实际间隙。 */
}

export interface FreePlacement {
  items: { id: string; x: number; y: number; w: number; h: number }[]
  slot: PlacementSlot
}

/**
 * 基于拖动前的完整网格几何（12列）解析自由布局上下/左右插入顺序。
 * 空列/空行允许，不受拖入卡自身尺寸影响；只有与某个明确间隙相邻才接管，不是全屏吸附。
 */
export function resolveFreePlacement(args: {
  items: readonly { id: string; x: number; y: number; w: number; h: number }[]
  dragged: string
  stacks: readonly { id: string; baseCardId: string; cards: readonly string[] }[]
  gridRect: { left: number; top: number }
  cellW: number
  cellH: number
  columns: number
  point: { x: number; y: number }
  slop?: number
}): FreePlacement | null {
  const { items, dragged, stacks, gridRect, cellW, cellH, columns, point } = args
  const self = items.find((item) => item.id === dragged)
  if (!self) return null
  // 注意：入参为拖动前的 12 列标准几何，不能用当前屏幕列数做 ratio。px 仅用于锚点组预览。
  const ratio = 1
  const visible = items.filter((i) => i.id !== dragged)
  // 纵向排序按“手指当前所在的列”找间隙，而不是沿用被拖卡的原列。
  // 从别的列拖到目标列中间也应成立；相等重叠时取原列/对齐列，避免边缘微抖忽然换列。
  const canonicalColPx = (cellW * columns) / 12
  const pointerColumn = canonicalColPx > 0 ? (point.x - gridRect.left) / canonicalColPx : NaN
  let targetX0 = self.x
  if (Number.isFinite(pointerColumn) && pointerColumn >= 0 && pointerColumn < 12) {
    const pointerCell = Math.floor(pointerColumn)
    const pointerCenter = pointerColumn + 0.5
    let bestCandidate: { x: number; score: number[] } | null = null
    for (let sx = 0; sx <= 12 - self.w; sx += 1) {
      const overlap = Math.max(0, Math.min(sx + self.w, pointerCell + 1) - Math.max(sx, pointerCell))
      const score = [overlap, sx % self.w === 0 ? 1 : 0, -Math.abs(sx + self.w / 2 - pointerCenter), sx === self.x ? 1 : 0]
      const better = !bestCandidate || score.some((value, index) =>
        value !== bestCandidate!.score[index] &&
        value > bestCandidate!.score[index] &&
        score.slice(0, index).every((v, i) => v === bestCandidate!.score[i]))
      if (better) bestCandidate = { x: sx, score }
    }
    if (bestCandidate) targetX0 = bestCandidate.x
  }
  let best: (PlacementSlot & { distance: number }) | null = null
  const stackForAnchor = new Map<string, { id: string; baseCardId: string; cards: readonly string[] }>()
  for (const st of stacks) if (st.cards.length >= 2 && st.cards.includes(st.baseCardId)) stackForAnchor.set(st.baseCardId, st)
  // 间隙检测按同一主轴邻列（垂直时需与原拖卡左右相交），避免把旁列卡片误当上下邻居。
  for (const axis of ['y', 'x'] as const) {
    const main = axis === 'y' ? 'y' : 'x'
    const cross = axis === 'y' ? 'x' : 'y'
    const mainPx = axis === 'y' ? cellH : ratio * cellW
    const pAxis = axis === 'y' ? point.y : point.x
    const origin = axis === 'y' ? gridRect.top : gridRect.left
    const c0 = axis === 'y' ? targetX0 : self.y
    const c1 = c0 + (axis === 'y' ? self.w : self.h)
    // 组内可见锚点/普通卡是物理占位；隐藏成员的原布局坐标只用于之后还原位置，不单独造格。
    const hiddenMembers = new Set(stacks.flatMap((st) => st.cards.filter((id) => id !== st.baseCardId)))
    const span = visible
      .filter((i) => !hiddenMembers.has(i.id) && i[cross] < c1 && i[cross] + i[cross === 'y' ? 'h' : 'w'] > c0)
      .map((i) => ({ ...i, startPx: origin + i[main] * mainPx, endPx: origin + (i[main] + i[main === 'y' ? 'h' : 'w']) * mainPx }))
      .sort((a, b) => a.startPx - b.startPx || a.endPx - b.endPx)
    const gaps: { before: (typeof span)[number] | null; after: (typeof span)[number] | null; at: number; lo: number; hi: number }[] = []
    const slopPx = args.slop ?? 32
    if (span.length > 0) {
      const first = span[0]
      const firstAt = first.startPx
      gaps.push({ before: first, after: null, at: firstAt, lo: firstAt - slopPx, hi: first.startPx + (first.endPx - first.startPx) * STACK_CENTER_EDGE_RATIO + slopPx })
      for (let i = 0; i < span.length - 1; i += 1) {
        const cur = span[i], next = span[i + 1]
        const beforeLen = cur.endPx - cur.startPx
        const nextLen = next.endPx - next.startPx
        // 原槽带覆盖整条间隙：上半归前卡、底部窄边 / 空隙归该间隙。卡片中心留给叠放。
        // 两侧按原框主区域给边带对称容差，未拖动时变大不动；密集贴边卡也能命中。
        const lo = cur.endPx - beforeLen * STACK_CENTER_EDGE_RATIO - slopPx
        const hi = next.startPx + nextLen * STACK_CENTER_EDGE_RATIO + slopPx
        gaps.push({ before: next, after: cur, at: (cur.endPx + next.startPx) / 2, lo, hi })
      }
      // 每个成员原格各自是同一个空间的槽；叠组隐藏成员的旧坐标不能另外制造候选。
      // 选主间隙（离指针最近）后，插在相邻原格中点下方都能触发间隙；上方优先级归槽和捕捉。
      const last = span[span.length - 1]
      const lastAt = last.endPx
      gaps.push({ before: null, after: last, at: lastAt, lo: lastAt - (last.endPx - last.startPx) * STACK_CENTER_EDGE_RATIO - slopPx, hi: lastAt + slopPx })
    } else {
      const emptyAt = origin + self[main] * mainPx
      gaps.push({ before: null, after: null, at: emptyAt, lo: emptyAt - slopPx, hi: emptyAt + slopPx })
    }
    for (const gap of gaps) {
      if (pAxis < gap.lo || pAxis > gap.hi) continue
      const distance = Math.abs(pAxis - gap.at)
      // 只保护当前间隙两侧的直接邻卡中间60%，留给原位叠放；同列其他行的卡不参与本次判定。
      const inProtectedCenter = [gap.before, gap.after].some((owner) => {
        const i = owner
        if (!i || i.w !== self.w || i.h !== self.h || i.x !== self.x) return false
        const o0 = origin + i[main] * mainPx
        const o1 = o0 + i[main === 'y' ? 'h' : 'w'] * mainPx
        return pAxis >= o0 + (o1 - o0) * STACK_CENTER_EDGE_RATIO && pAxis <= o1 - (o1 - o0) * STACK_CENTER_EDGE_RATIO
      })
      if (inProtectedCenter) continue
      const beforeStack = gap.before ? stackForAnchor.get(gap.before.id) ?? null : null
      const afterStack = gap.after ? stackForAnchor.get(gap.after.id) ?? null : null
      const edgeStack = beforeStack ?? afterStack
      // 单卡1与叠组12之间是真实排序间隙：双方都存在时按普通顺序插入3(1,3,12)，
      // 不再把3塞成组的顶卡。只有最上/最下没有相邻卡的那一侧，才留给叠组边槽入口。
      if (edgeStack && edgeStack.cards.length > 1 && !(gap.before && gap.after) && visible.some((i) => i.id === edgeStack.baseCardId && i.w === self.w && i.h === self.h)) continue
      // 有相邻卡在另一侧的间隙只改变空间顺序，不把3加进组里；组成员管理仍由弹窗明确操作。
      const stack = gap.before && gap.after ? null : beforeStack
      // 组在间隙后则插到顶部，在间隙前则插到底部；已有成员舍顺序不变。
      const canonical = stack && stack.cards.includes(dragged) ? null : stack
      const sl: PlacementSlot = {
        id: `${axis}:${gap.after?.id ?? 'START'}`, axis,
        afterId: gap.after?.id ?? null, beforeId: gap.before?.id ?? null,
        stackId: canonical?.id ?? null, stackBaseId: canonical?.baseCardId ?? null,
        // 小组预览采用同尺寸卡「中心=叠到锚点」、邻接边带=插单卡；不把整个紧凑卡框误解为组内间隙。
        stackEnd: canonical ? (beforeStack ? 'top' : null) : null,
      }
      if (!best || distance < best.distance) best = { ...sl, distance }
    }
  }
  if (!best) return null
  const out = items.map((i) => ({ ...i }))
  const moving = out.find((i) => i.id === dragged)!
  const hiddenMembers = new Set(stacks.flatMap((st) => st.cards.filter((id) => id !== st.baseCardId)))
  if (best.axis === 'y') moving.x = targetX0
  // 只把插槽所在列/行里真正挡住新占位的项顺移到需要的最近空位。前卡绝不下推，
  // 原来的空隙/空行保留；不能一律给后面所有卡加高度（会凭空白增空行、覆盖叠组锚点/隐藏成员）。
  if (best.axis === 'y') {
    const after = best.afterId ? out.find((i) => i.id === best.afterId) : null
    const before = best.beforeId ? out.find((i) => i.id === best.beforeId) : null
    const overlapsColumn = (i: { x: number; w: number }, j: { x: number; w: number }) => Math.min(i.x + i.w, j.x + j.w) - Math.max(i.x, j.x) > 0
    if (after) {
      const targetRow = after.y + after.h
      moving.y = targetRow
      let bottom = targetRow + moving.h
      const behind = out
        .filter((it) => it.id !== dragged && !hiddenMembers.has(it.id) && it.y >= targetRow - 1e-4 && overlapsColumn(it, moving))
        .sort((a, b) => a.y - b.y || a.x - b.x)
      for (const it of behind) {
        if (it.y < bottom - 1e-4) it.y = bottom
        bottom = Math.max(bottom, it.y + it.h)
      }
    } else if (before) {
      const targetRow = before.y
      moving.y = targetRow
      let bottom = targetRow + moving.h
      const behind = out
        .filter((it) => it.id !== dragged && !hiddenMembers.has(it.id) && it.y >= targetRow - 1e-4 && overlapsColumn(it, moving))
        .sort((a, b) => a.y - b.y || a.x - b.x)
      for (const it of behind) {
        if (it.y < bottom - 1e-4) it.y = bottom
        bottom = Math.max(bottom, it.y + it.h)
      }
    }
  } else {
    const after = best.afterId ? out.find((i) => i.id === best.afterId) : null
    const before = best.beforeId ? out.find((i) => i.id === best.beforeId) : null
    const overlapsRow = (i: { y: number; h: number }, j: { y: number; h: number }) => Math.min(i.y + i.h, j.y + j.h) - Math.max(i.y, j.y) > 0
    if (after) {
      const targetCol = after.x + after.w
      moving.x = targetCol
      let right = targetCol + moving.w
      const behind = out
        .filter((it) => it.id !== dragged && !hiddenMembers.has(it.id) && it.x >= targetCol - 1e-4 && overlapsRow(it, moving))
        .sort((a, b) => a.x - b.x || a.y - b.y)
      for (const it of behind) {
        if (it.x < right - 1e-4) it.x = right
        right = Math.max(right, it.x + it.w)
      }
    } else if (before) {
      const targetCol = before.x
      moving.x = targetCol
      let right = targetCol + moving.w
      const behind = out
        .filter((it) => it.id !== dragged && !hiddenMembers.has(it.id) && it.x >= targetCol - 1e-4 && overlapsRow(it, moving))
        .sort((a, b) => a.x - b.x || a.y - b.y)
      for (const it of behind) {
        if (it.x < right - 1e-4) it.x = right
        right = Math.max(right, it.x + it.w)
      }
    }
  }
  return { items: out, slot: { id: best.id, axis: best.axis, afterId: best.afterId, beforeId: best.beforeId, stackId: best.stackId, stackBaseId: best.stackBaseId, stackEnd: best.stackEnd } }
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
      point.x < x0 + box.width * STACK_CENTER_EDGE_RATIO || point.x > x1 - box.width * STACK_CENTER_EDGE_RATIO ||
      point.y < y0 + box.height * STACK_CENTER_EDGE_RATIO || point.y > y1 - box.height * STACK_CENTER_EDGE_RATIO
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
