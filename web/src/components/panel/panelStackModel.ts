/**
 * 网格内叠放（海报墙）的布局数据模型。
 *
 * 用户确认的最新交互：
 * - 没有独立的「叠放模式」；叠放是网格编辑态里的操作：拖着一张卡到同尺寸的另一张卡身上，
 *   两张就重叠成一叠。落点卡留在原网格格作为锚点（`baseCardId`），拖入卡成为当前顶卡（`cards[0]`）。
 * - 拖到另一张卡的上/下/左/右位置 -> GridStack 正常的网格移动换位/换序（不建叠）。
 * - 叠起来以后（非编辑态）在锚点网格格内渲染卡堆：顶卡完整，后卡右后露边；左右滑动循环翻页。
 *   网格布局 `web.panel.grid.{tabId}` 的 x/y/w/h 不被叠放改动，非编辑态只是不再单独显示叠内非锚点成员。
 *
 * 存储（按页签，settings 键，不碰数据库 schema）：
 *   web.panel.stack.{tabId} = { v: 1, stacks: [{ id, baseCardId, cards: [cardId...] }] }
 *   - `cards` 是整叠成员顺序：cards[0] 为展示顶卡；`baseCardId` 为落点锚点。
 *   - 相同 `w×h`（12 列网格基准两维都相等）才允许同叠；一张卡只能进一个叠；
 *     停用/删除/尺寸不同 -> normalizeStacks 自动退出（单卡散叠，卡不丢）。
 */

/** 网格卡尺寸（12 列基准占格） */
export interface StackCardSize {
  cardId: string
  w: number
  h: number
}

/** 保存的一叠：成员顺序 = 展示层序（index 0 是当前顶卡）；baseCardId 保留落点（非空） */
export interface PanelStack {
  id: string
  baseCardId: string
  cards: string[]
}

export const PANEL_STACK_VERSION = 1

/** settings 键：每个页签的叠放表 */
export function panelStackStorageKey(tabId: string): string {
  return `web.panel.stack.${tabId}`
}

/** 解析叠放表；非法数据一律当作没有叠放（不破坏网格） */
export function parsePanelStacks(raw: string | null | undefined): PanelStack[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return []
    const root = parsed as { v?: unknown; stacks?: unknown }
    if (root.v !== 1 && root.v !== PANEL_STACK_VERSION) return []
    if (!Array.isArray(root.stacks)) return []
    const out: PanelStack[] = []
    const seen = new Set<string>()
    for (const rawStack of root.stacks) {
      if (!rawStack || typeof rawStack !== 'object') continue
      const item = rawStack as { id?: unknown; baseCardId?: unknown; cards?: unknown }
      if (typeof item.id !== 'string' || !item.id.trim()) continue
      if (typeof item.baseCardId !== 'string' || !Array.isArray(item.cards)) continue
      const cards: string[] = []
      for (const c of item.cards) {
        if (typeof c !== 'string' || !c || seen.has(c)) continue
        seen.add(c)
        cards.push(c)
      }
      if (cards.length < 2) continue
      out.push({ id: item.id, baseCardId: item.cards.includes(item.baseCardId) ? item.baseCardId : cards[0], cards })
    }
    return out
  } catch {
    return []
  }
}

/** 序列化为 settings 值 */
export function serializePanelStacks(stacks: readonly PanelStack[]): string {
  return JSON.stringify({ v: PANEL_STACK_VERSION, stacks })
}

/** 卡片尺寸查表（不存在返回 null） */
function sizeOf(sizes: ReadonlyMap<string, StackCardSize>, cardId: string): StackCardSize | null {
  return sizes.get(cardId) ?? null
}

/** 同尺寸判定：占格 `(w,h)` 两维都相等（同尺寸才可叠） */
export function sameStackSize(a: StackCardSize | null | undefined, b: StackCardSize | null | undefined): boolean {
  return !!a && !!b && a.w === b.w && a.h === b.h
}

/**
 * 规范化叠放表：
 * - 一卡只可属于一叠；只保留仍存在的卡（`validIds`）且**同一 `(w,h)`** 的连续成员；
 * - `baseCardId` 必须还在该叠内，否则取首个成员；
 * - 少于 2 张的叠删除；
 * 返回清洗后的新数组（不改入参）。`validIds` 为 null 表示不按存在性过滤（测试用）。
 */
export function normalizeStacks(
  stacks: readonly PanelStack[],
  sizes: ReadonlyMap<string, StackCardSize>,
  validIds: ReadonlySet<string> | null = null,
): PanelStack[] {
  const out: PanelStack[] = []
  const used = new Set<string>()
  for (const raw of stacks) {
    if (!raw || typeof raw.id !== 'string' || !raw.id) continue
    const cleaned: string[] = []
    for (const cardId of raw.cards) {
      if (used.has(cardId) || cleaned.includes(cardId)) continue
      if (validIds && !validIds.has(cardId)) continue
      const size = sizeOf(sizes, cardId)
      if (!size) continue
      if (cleaned.length === 0) {
        cleaned.push(cardId)
      } else {
        // 与组内首卡同尺寸才可叠（卡片 resize 后不同尺寸自动退回游离态）
        const first = sizeOf(sizes, cleaned[0])
        if (sameStackSize(first, size)) cleaned.push(cardId)
      }
    }
    if (cleaned.length < 2) continue
    for (const cardId of cleaned) used.add(cardId)
    out.push({
      id: raw.id,
      baseCardId: cleaned.includes(raw.baseCardId) ? raw.baseCardId : cleaned[0],
      cards: cleaned,
    })
  }
  return out
}

/** 找某卡所在的叠（没有返回 null） */
export function stackOfCard(stacks: readonly PanelStack[], cardId: string): PanelStack | null {
  return stacks.find((s) => s.cards.includes(cardId)) ?? null
}

/**
 * 拖放动作：把 `draggedCardId` 拖到 `targetCardId` 上。
 *
 * - `intent === 'stack'`（落在同尺寸卡身上）：
 *   两张都游离 -> 新建一叠（落点卡在下，拖入卡在顶：`cards = [dragged, target]`）；
 *   一方已入叠、另一方游离且同尺寸 -> 拖入卡放到该叠**顶部**（cards[0]）；若拖入的是已叠卡要移动，
 *   先拆出（拆叠后剩余的 1 张退回游离，成功时全部合法）；
 *   两张在不同叠 -> 把拖入卡所在的整叠合并到目标叠下方（保持各自内部顺序）？首版：只移动**被拖的单张卡**到目标叠顶，
 *   保证不丢卡、可预测；合并整叠暂不做。
 * - 尺寸不同 / 目标与拖入相同 / 卡不存在 -> `{ ok: false, reason }`，不改动。
 * 返回 `{ stacks, changed }`，以及给用户看的 `message`（可选）。
 */
export function dropCardOntoStack(
  stacks: readonly PanelStack[],
  sizes: ReadonlyMap<string, StackCardSize>,
  draggedCardId: string,
  targetCardId: string,
  newStackId: (targetCardId: string, draggedCardId: string) => string,
): { stacks: PanelStack[]; ok: boolean; reason?: 'missing' | 'same' | 'size'; message?: string } {
  if (draggedCardId === targetCardId) return { stacks: [...stacks], ok: false, reason: 'same' }
  const draggedSize = sizeOf(sizes, draggedCardId)
  const targetSize = sizeOf(sizes, targetCardId)
  if (!draggedSize || !targetSize) return { stacks: [...stacks], ok: false, reason: 'missing' }
  if (!sameStackSize(draggedSize, targetSize)) {
    return {
      stacks: [...stacks],
      ok: false,
      reason: 'size',
      message: `只有同样大小的卡片才能叠放在一起（拖入 ${draggedSize.w}×${draggedSize.h}，目标 ${targetSize.w}×${targetSize.h}）`,
    }
  }

  // 先摘出拖入卡（若它在某个叠里）：其余成员若仍≥2 保留，否则整叠拆散
  const remaining: PanelStack[] = []
  for (const stack of stacks) {
    if (!stack.cards.includes(draggedCardId)) {
      remaining.push({ ...stack, cards: [...stack.cards] })
      continue
    }
    const rest = stack.cards.filter((id) => id !== draggedCardId)
    if (rest.length >= 2 && rest.every((id) => sameStackSize(sizeOf(sizes, id), draggedSize))) {
      remaining.push({
        ...stack,
        baseCardId: rest.includes(stack.baseCardId) ? stack.baseCardId : rest[0],
        cards: rest,
      })
    }
  }

  const targetStack = remaining.find((s) => s.cards.includes(targetCardId))
  if (targetStack) {
    // 拖入卡放到该叠顶部（当前展示卡）；其余顺序保持
    targetStack.cards = [draggedCardId, ...targetStack.cards.filter((id) => id !== draggedCardId)]
    return { stacks: normalizeStacks(remaining, sizes), ok: true }
  }

  // 目标游离：新建一叠，拖入卡在顶、落点卡在下
  const created: PanelStack = {
    id: newStackId(targetCardId, draggedCardId),
    baseCardId: targetCardId,
    cards: [draggedCardId, targetCardId],
  }
  return { stacks: normalizeStacks([...remaining, created], sizes), ok: true }
}

/** 从某叠中把一张卡拆出来（返回剩余） */
export function removeCardFromStacks(
  stacks: readonly PanelStack[],
  cardId: string,
  sizes: ReadonlyMap<string, StackCardSize>,
): PanelStack[] {
  return normalizeStacks(
    stacks.map((s) => ({
      ...s,
      cards: s.cards.filter((id) => id !== cardId),
      baseCardId: s.baseCardId === cardId ? (s.cards.find((id) => id !== cardId) ?? s.baseCardId) : s.baseCardId,
    })),
    sizes,
  )
}

/**
 * 把卡片插入已有叠组内指定位置（保留原有成员的顺序与归属；移入卡若原属另一叠，
 * 原叠按 normalizeStacks 的规则出现不足2张自动散开）。不会改变被叠组的锚点/genuine stack id，
 * 隐藏成员坐标仍由完整 layout 表保存，因此插入后拆出/重排仍能恢复。
 */
export function insertCardIntoStack(
  stacks: readonly PanelStack[],
  sizes: ReadonlyMap<string, StackCardSize>,
  cardId: string,
  anchorCardId: string,
  index: number,
): { ok: boolean; stacks: PanelStack[]; reason?: 'missing' | 'same' | 'size' } {
  const ownSize = sizeOf(sizes, cardId)
  const anchorSize = sizeOf(sizes, anchorCardId)
  if (!ownSize || !anchorSize) return { ok: false, stacks: [...stacks], reason: 'missing' }
  if (cardId === anchorCardId) return { ok: false, stacks: [...stacks], reason: 'same' }
  if (!sameStackSize(ownSize, anchorSize)) return { ok: false, stacks: [...stacks], reason: 'size' }
  const target = stacks.find((s) => s.cards.includes(anchorCardId) && s.cards.length >= 2)
  if (!target) return { ok: false, stacks: [...stacks], reason: 'missing' }
  const targetIndex = stacks.indexOf(target)
  const restOfTarget = target.cards.filter((id) => id !== cardId)
  const slot = Math.max(0, Math.min(restOfTarget.length, index))
  const inserted = [...restOfTarget.slice(0, slot), cardId, ...restOfTarget.slice(slot)]
  const next = stacks.map((stack, i) => i === targetIndex
    ? { ...stack, cards: inserted, baseCardId: inserted.includes(stack.baseCardId) ? stack.baseCardId : inserted[0] }
    : { ...stack, cards: stack.cards.filter((id) => id !== cardId) })
  return { ok: true, stacks: normalizeStacks(next, sizes) }
}

/** 叠放展示：返回 `cardId → 顶层是否/成员数`；第一项是顶卡（cards[0]） */
export function stackMemberMap(stacks: readonly PanelStack[]): Map<string, { stackId: string; index: number; count: number; top: string }> {
  const map = new Map<string, { stackId: string; index: number; count: number; top: string }>()
  for (const stack of stacks) {
    for (let i = 0; i < stack.cards.length; i += 1) {
      map.set(stack.cards[i], { stackId: stack.id, index: i, count: stack.cards.length, top: stack.cards[0] })
    }
  }
  return map
}

// ---------- 拖放落点区（前/后/左/右 vs 落在卡身叠放） ----------

/** 命中区域：中心区（叠放）；边缘（调换位置/顺序） */
export type DropZone = 'onto' | 'above' | 'below' | 'left' | 'right'

export interface DropRect {
  left: number
  top: number
  width: number
  height: number
}

/** 中心叠到判定：外缘各 30% 留给调位/插入，仅中央 40%×40% 算叠到，缩小误叠范围。 */
export const STACK_CENTER_EDGE_RATIO = 0.3

/**
 * 按「最终落点」判区（文件夹逻辑）：
 * - 目标卡矩形 = 拖动结束后**最终网格布局**该卡的像素框（不是拖动开始时的位置）；
 * - 落点距离卡框外边界在 STACK_CENTER_EDGE_RATIO 比例内（30%）或卡框外、≤40px → 边缘 above/below/left/right；
 * - 落在内 40%×40% 中心区域 → onto（叠放；还要求同尺寸）；
 * - 更远处 → null（交给 GridStack 正常落位，不改）。
 */
export const REORDER_EDGE_PX = 40
export const dropZoneAt = (rect: DropRect, clientX: number, clientY: number, edgeRatio = STACK_CENTER_EDGE_RATIO): DropZone | null => {
  if (rect.width <= 0 || rect.height <= 0) return null
  const nx = (clientX - rect.left) / rect.width
  const ny = (clientY - rect.top) / rect.height
  const inX = nx >= 0 && nx <= 1
  const inY = ny >= 0 && ny <= 1
  if (inX && inY) {
    const r = Math.max(0.05, Math.min(0.45, edgeRatio))
    const edgeX = (nx < r) || (nx > 1 - r)
    const edgeY = (ny < r) || (ny > 1 - r)
    if (!edgeX && !edgeY) return 'onto'
    // 先比横向还是纵向更靠边（归一化），给最近的边
    if (edgeX && edgeY) {
      const distLeft = nx, distRight = 1 - nx, distTop = ny, distBottom = 1 - ny
      const min = Math.min(distLeft, distRight, distTop, distBottom)
      if (min === distLeft) return 'left'
      if (min === distRight) return 'right'
      if (min === distTop) return 'above'
      return 'below'
    }
    if (edgeX) return nx < r ? 'left' : 'right'
    return ny < r ? 'above' : 'below'
  }
  // 卡框外：沿用 40px 吸附边带（可抓边触发换位）
  const dx = !inX ? (nx < 0 ? -nx * rect.width : (nx - 1) * rect.width) : 0
  const dy = !inY ? (ny < 0 ? -ny * rect.height : (ny - 1) * rect.height) : 0
  const reach = Math.max(REORDER_EDGE_PX, edgeRatio * Math.min(rect.width, rect.height) * 0.5)
  if (dx <= reach && dy <= reach) {
    if (dx === 0) return ny < 0 ? 'above' : 'below'
    if (dy === 0) return nx < 0 ? 'left' : 'right'
    return dx >= dy ? (nx < 0 ? 'left' : 'right') : (ny < 0 ? 'above' : 'below')
  }
  return null
}

/** 提示文案：落点区域+目标是否同尺寸+目标是否已在叠中 */
export function stackDropMessage(zone: DropZone, sameSize: boolean, targetHasStack: boolean): string {
  if (zone !== 'onto') {
    const label = zone === 'above' ? '上方' : zone === 'below' ? '下方' : zone === 'left' ? '左侧' : '右侧'
    return `放到目标卡片${label}：调换位置/顺序`
  }
  if (!sameSize) return '尺寸不同：只能调换位置，不能叠放'
  return targetHasStack ? '叠放到该卡堆顶部' : '叠放成卡堆'
}

/** 卡片是否参与可见叠（来自当前叠放表，且卡片已启用） */
export function isStackMember(stack: PanelStack, cardId: string): boolean {
  return stack.cards.includes(cardId)
}

/** 锚点：优先 baseCardId；若被移除/停用则取叠内第一个仍启用的卡，没有就空（调用方负责清理） */
export function stackAnchorId(stack: PanelStack): string {
  return stack.baseCardId
}

/** 把一张卡放进一个新叠（base = 锚点；被拖入的 top 成为顶卡） */
export function createStackForDrop(baseCardId: string, draggedCardId: string, id: string): PanelStack {
  return { id, baseCardId, cards: [draggedCardId, baseCardId] }
}

/**
 * 把 baseCardId 从它当前叠中拆出（只拆这一张，不连带别的成员）：
 * 仅用于用户把已经叠在其上的卡再拖走或从叠中移出（预留，首版 UI 没有单独拆叠按钮）。
 */
/**
 * 可见网格项过滤（编辑与非编辑一致）：只在网格保留每叠锚点一张，其他同尺寸成员由 PanelStack
 * 这一个格子里的层叠视图呈现；不能把非锚点成员继续作为独立网格卡渲染，否则编辑态会重复遗留。
 * 成员卡本身没有被移除或停用，仍保存在全量布局/叠表里可移出、还原与持久化。
 */
export function shouldShowStandaloneCard(
  cardId: string,
  _editing: boolean,
  enabled: ReadonlySet<string>,
  stacks: readonly PanelStack[],
): boolean {
  if (!enabled.has(cardId)) return false
  return !stacks.some((stack) => stack.cards.includes(cardId) && stack.baseCardId !== cardId)
}

/** 事件的屏幕坐标：鼠标用 clientX/Y，触屏优先 changedTouches[0]。 */
export function pointerPoint(event: Event): { x: number; y: number } | null {
  const touches = (event as TouchEvent).changedTouches
  const touch = touches && touches.length > 0 ? touches[0] : (event as TouchEvent).touches?.[0]
  const e = touch ?? (event as MouseEvent)
  if (!e || !Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return null
  return { x: e.clientX, y: e.clientY }
}

export function detachStackPreview(stacks: readonly PanelStack[], cardId: string): PanelStack[] {
  return stacks
    .map((s) => ({ ...s, cards: s.cards.filter((id) => id !== cardId) }))
    .filter((s) => s.cards.length >= 2)
    .map((s) => ({ ...s, baseCardId: s.cards.includes(s.baseCardId) ? s.baseCardId : s.cards[0] }))
}


/**
 * 展示/布局用：把卡片尺寸表与叠放表合成「网格实际显示项」。
 *
 * - 每叠只让 `baseCardId`（落点卡，位于它的网格格内）作为 `primary: true` 在该格渲染；
 * - 其它成员 `hiddenBy: { stackId, topCardId }` 仍在同一张网格引擎里保留卡片与数据，
 *   非编辑态只由锚点格的 PanelStack 渲染整叠（编辑态仍各自占原格）；
 * - 顺序：原布局顺序，`cards[0]` 是整叠当前顶卡；不修改 x/y/w/h；
 * - 叠内成员所用尺寸；`stackMembers` 供 CardWidget 读。
 */
export interface StackMemberView {
  stackId: string
  /** 整叠成员顺序：cards[0] 是顶卡 */
  cards: string[]
  /** 本组件渲染的 baseCardId（网格格锚点） */
  primaryCardId: string
}

export function visibleStackCards<T extends { cardId: string }>(
  cards: readonly T[],
  stacks: readonly PanelStack[],
): { visible: T[]; members: Map<string, StackMemberView>; primaryByStack: Map<string, string> } {
  const visible: T[] = []
  const members = new Map<string, StackMemberView>()
  const primaryByStack = new Map<string, string>()
  for (const stack of stacks) {
    primaryByStack.set(stack.id, stack.baseCardId)
    const view: StackMemberView = {
      stackId: stack.id,
      cards: stack.cards,
      primaryCardId: stack.baseCardId,
    }
    for (const cardId of stack.cards) members.set(cardId, view)
  }
  for (const card of cards) {
    const m = members.get(card.cardId)
    if (!m || m.primaryCardId === card.cardId) visible.push(card)
  }
  return { visible, members, primaryByStack }
}


/** 网格投影（两态统一）：每叠只保留锚点卡；其余成员仍在全部卡片/布局/叠表中。 */
export function editVisibleCards<T extends { cardId: string; enabled?: boolean }>(cards: readonly T[], stacks: readonly PanelStack[]): T[] {
  const enabled = new Set(cards.filter((card) => card.enabled !== false).map((card) => card.cardId))
  return cards.filter((card) => shouldShowStandaloneCard(card.cardId, true, enabled, stacks))
}
