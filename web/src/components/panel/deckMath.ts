/**
 * 海报墙 · 叠放翻页的纯函数层（无 React / DOM 依赖，便于 Node 单测）。
 *
 * 叠放不再是独立视图/双模式：它是网格编辑里的交互（卡片叠放表见 panelStackModel.ts），
 * 这里只负责：组内循环取下一张、一次滑动方向判定、`prefers-reduced-motion` 之外的近似露边参数。
 */

/** 在 n 张卡的叠内按 delta 循环取下一张（左右都循环；n<=0 返回 0；n=1 恒为 0） */
export function cycleDeckIndex(index: number, delta: number, total: number): number {
  if (total <= 0) return 0
  const safe = Number.isFinite(index) ? Math.trunc(index) : 0
  return (((safe + delta) % total) + total) % total
}

/** 归一化当前索引到 [0, total) */
export function normalizeDeckIndex(index: number, total: number): number {
  if (total <= 0) return 0
  const safe = Number.isFinite(index) ? Math.trunc(index) : 0
  return ((safe % total) + total) % total
}

export type DeckSlideDirection = 'left' | 'right' | 'none'

/**
 * 一次横向滑动结束时决定翻页方向：左滑 → 下一张（+1），右滑 → 上一张（-1）。
 * `dx` 是终点减起点（向左为负）；`dy` 用来确认这是横向手势而非纵向滚动。
 * 阈值默认 24px（卡片宽约 300–600px 的 5–8%）；`velocity` 单位 px/ms 可加速触发短促轻扫。
 */
export function deckSlideDirection(
  dx: number,
  dy: number,
  elapsedMs: number,
  options: { thresholdPx?: number; velocityPxPerMs?: number } = {},
): DeckSlideDirection {
  const threshold = options.thresholdPx ?? 24
  const velocityThreshold = options.velocityPxPerMs ?? 0.35
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return 'none'
  const absX = Math.abs(dx)
  const absY = Math.abs(dy)
  // 主要沿纵向的拖动不翻页，避免和卡片内部内容滚动冲突
  if (absX < absY * 1.1) return 'none'
  const velocity = elapsedMs > 0 ? absX / elapsedMs : 0
  if (absX < threshold && velocity < velocityThreshold) return 'none'
  if (dx < 0) return 'left'
  if (dx > 0) return 'right'
  return 'none'
}

/**
 * 当前页露出时，后一张卡相对前一张卡的横向偏移（正=右侧露出的宽度，px）。
 * 不是精确 1/7：按卡片宽度的近似比例递减（首层约 8%，其后每层减半再保底 2px），
 * 仅供自研叠放舞台（P0-1 已决定不使用 Swiper 的 cards effect）。
 */
export function deckPeekOffsets(cardWidth: number, depth: number): number {
  const base = Math.max(6, Math.round(cardWidth * 0.08))
  let offset = base
  for (let level = 1; level < depth; level += 1) offset = Math.max(2, Math.round(offset / 2))
  return offset
}

/** 页面可见时最多绘制的层数（最深 5 层，其余只在索引里） */
export const DECK_VISIBLE_DEPTH = 5
