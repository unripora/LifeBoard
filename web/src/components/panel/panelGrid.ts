import type { Breakpoint } from 'gridstack'
import type { GridStackWidget } from 'gridstack/dist/react'
import type { PanelCardDto } from '../../bridge/types'

/**
 * 面板网格（GridStack）的常量与纯布局换算。
 *
 * 桌面端与 Android WebView 共用同一套网格：GridStack 自己按容器宽度切换列数，
 * 不再需要 RGL 的像素测量，也不再需要手机端的显式排序按钮。
 */

/** 卡片组件在 GridStack 里的注册名（`components` 映射的键） */
export const PANEL_GRID_COMPONENT = 'PanelCardWidget'

/** 布局坐标的基准列数：屏幕上的列数在 2–4 之间切换，存储统一折算到 12 列 */
export const PANEL_GRID_COLUMNS = 12

/** 单行高度（px）与卡片间距（px）
 *
 * 行高 20px 是为插件卡「按内容自适应」留出的细粒度：
 * 卡片像素高度 = h × 20 + (h - 1) × 8，量化误差不超过一行。
 */
export const PANEL_GRID_ROW_HEIGHT = 20
export const PANEL_GRID_MARGIN = 8

/** 布局存储版本；v1（60px 行高）读取时按像素等价迁移到 v2 */
export const PANEL_GRID_VERSION = 2

/** 拖动时不触发整卡拖拽的元素（按钮、输入框、编辑条等） */
export const PANEL_GRID_DRAG_CANCEL =
  'button, a, input, select, textarea, .lb-card-edit, .lb-no-drag'

/**
 * 随窗口宽度切换列数。
 *
 * GridStack 的 `breakpoints` 语义是「最大宽度」：列表按宽度降序，逐项命中到更窄的
 * 列数。首项不设真实上限，兜住超宽屏。对应关系：
 * ≥1400 → 4 列、≥1000 → 3 列、其余 → 2 列（最小 2 列，与手机一致）。
 */
export const PANEL_GRID_BREAKPOINTS: Breakpoint[] = [
  { w: 99999, c: 4 },
  { w: 1399, c: 3 },
  { w: 999, c: 2 },
]

/** 与 `PANEL_GRID_BREAKPOINTS` 同源的列数计算，供首帧构造 children 用 */
export function panelGridColumns(width: number): number {
  let columns = PANEL_GRID_BREAKPOINTS[0].c
  for (const bp of PANEL_GRID_BREAKPOINTS) {
    if (width > (bp.w ?? 0)) break
    columns = bp.c
  }
  return columns
}

/** 单个卡片的持久化布局（x/y/w 以 12 列为基准） */
export interface PanelGridItem {
  id: string
  x: number
  y: number
  w: number
  h: number
}

/** 每个页签一份布局 */
export function panelGridStorageKey(tabId: string): string {
  return `web.panel.grid.${tabId}`
}

/** 解析 settings 里的布局；格式不对返回 null，让调用方回落到自动排布 */
export function parsePanelGrid(value: string | null): PanelGridItem[] | null {
  if (!value) return null
  try {
    const parsed: unknown = JSON.parse(value)
    if (!parsed || typeof parsed !== 'object') return null
    const stored = parsed as { v?: unknown; items?: unknown }
    // v1 的行高是 60px，v2 是 20px：按像素等价折算行数，避免卡片变矮
    if ((stored.v !== 1 && stored.v !== PANEL_GRID_VERSION) || !Array.isArray(stored.items)) {
      return null
    }
    const legacy = stored.v === 1
    const items: PanelGridItem[] = []
    for (const raw of stored.items) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      if (typeof item.id !== 'string') continue
      const x = toGridNumber(item.x, 0, 0)
      const y = toGridNumber(item.y, 0, 0)
      const w = toGridNumber(item.w, 1, 1)
      const h = toGridNumber(item.h, 1, 1)
      items.push({
        id: item.id,
        x: Math.min(x, PANEL_GRID_COLUMNS - 1),
        // 行数只影响纵向排布，y 按行号同倍放大，保持相对顺序
        // 旧行高 60、新行高 20，像素等价倍数是 3
        y: legacy ? y * 3 : y,
        w: Math.min(w, PANEL_GRID_COLUMNS),
        h: legacy ? Math.max(1, h * 3) : h,
      })
    }
    return items
  } catch {
    return null
  }
}

/** 读取节点几何 → 12 列基准的持久化布局 */
export function capturePanelGrid(
  nodes: readonly {
    id?: unknown
    x?: number
    y?: number
    w?: number
    h?: number
  }[],
  columns: number,
): PanelGridItem[] {
  const ratio = PANEL_GRID_COLUMNS / Math.max(1, columns)
  return nodes.flatMap((node) => {
    if (typeof node.id !== 'string') return []
    return [
      {
        id: node.id,
        x: Math.max(0, Math.round((node.x ?? 0) * ratio)),
        y: Math.max(0, Math.round(node.y ?? 0)),
        w: clamp(Math.round((node.w ?? 1) * ratio), 1, PANEL_GRID_COLUMNS),
        h: Math.max(1, Math.round(node.h ?? 1)),
      },
    ]
  })
}

/**
 * 把卡片与已存布局合成 GridStack 的 children。
 *
 * - 已保存的卡片保留位置，新卡片追加到最底部；
 * - 已删除的卡片自然被丢弃（只按当前卡片列表遍历）；
 * - 统一折算成当前屏幕的列数，避免 12 列坐标在 2 列网格里越界。
 */
export function buildGridWidgets(
  cards: PanelCardDto[],
  stored: PanelGridItem[],
  columns: number,
  tabId: string,
): GridStackWidget[] {
  const byId = new Map(stored.map((item) => [item.id, item]))
  let bottom = 0
  for (const card of cards) {
    const saved = byId.get(card.cardId)
    if (saved) bottom = Math.max(bottom, saved.y + saved.h)
  }

  let x = 0
  let y = bottom
  let rowHeight = 0
  for (const card of cards) {
    if (byId.has(card.cardId)) continue
    // 新卡片的默认宽度先按当前列数算，再折回 12 列存储：
    // 手机上宽卡（图表/大插件卡）初始即占满整行，不会被挤成细条。
    const w = widthForNewCard(card, columns)
    const h = defaultCardRows(card)
    if (x + w > PANEL_GRID_COLUMNS) {
      x = 0
      y += rowHeight
      rowHeight = 0
    }
    byId.set(card.cardId, { id: card.cardId, x, y, w, h })
    rowHeight = Math.max(rowHeight, h)
    x += w
  }

  return cards.map((card) => {
    const item = byId.get(card.cardId)!
    const w = scaleWidth(item.w, columns)
    const x = clamp(
      Math.round((item.x * columns) / PANEL_GRID_COLUMNS),
      0,
      Math.max(0, columns - w),
    )
    return {
      id: card.cardId,
      x,
      y: item.y,
      w,
      h: item.h,
      component: PANEL_GRID_COMPONENT,
      // props 只放字符串：GridStack 的 save() 会把它一并序列化
      props: { cardId: card.cardId, tabId },
    }
  })
}

/** 默认行数：待办列表较高，图表/插件卡留出内容空间，其余保持紧凑
 *
 * 数值已按 20px 行高折算，像素高度与行高 60px 时的旧默认基本一致。
 */
export function defaultCardRows(card: PanelCardDto): number {
  switch (card.type) {
    case 'TODO':
      return 20
    case 'CHART':
    case 'PLUGIN_WIDGET':
      return 15
    default:
      return 10
  }
}

/**
 * 默认宽度（12 列基准）：colSpan 1 → 3 列（4 列屏占 1/4），
 * colSpan 2 → 6 列（4 列屏占 1/2），再宽就按整行封顶。
 */
export function defaultGridWidth(card: PanelCardDto): number {
  return Math.min(PANEL_GRID_COLUMNS, cardSpan(card) * 3)
}

/** 12 列基准宽 → 当前列数 */
function scaleWidth(width: number, columns: number): number {
  return clamp(
    Math.round((width * columns) / PANEL_GRID_COLUMNS),
    1,
    columns,
  )
}

/** 新卡片在当前列数下的可见宽度，再折回 12 列基准 */
function widthForNewCard(card: PanelCardDto, columns: number): number {
  const canonical = defaultGridWidth(card)
  const visible =
    columns <= 2 && canonical >= PANEL_GRID_COLUMNS / 2
      ? columns
      : scaleWidth(canonical, columns)
  return clamp(
    Math.round((visible * PANEL_GRID_COLUMNS) / columns),
    1,
    PANEL_GRID_COLUMNS,
  )
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function toGridNumber(value: unknown, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.round(value))
}

/** 解析卡片 configJson 为对象；非对象或解析失败返回 null */
export function cardConfigObject(card: PanelCardDto): Record<string, unknown> | null {
  if (!card.configJson) return null
  try {
    const parsed: unknown = JSON.parse(card.configJson)
    if (typeof parsed !== 'object' || parsed === null) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * 卡片默认跨列数（1-6）。
 *
 * 优先读 configJson.colSpan（用户手动设过的宽度）；否则 CHART 默认 2，
 * 插件大卡 2，其余 1。窄屏压缩交给 GridStack 的列数切换，不在 JS 里判断。
 */
export function cardSpan(card: PanelCardDto): number {
  const saved = cardConfigObject(card)?.colSpan
  if (typeof saved === 'number' && saved >= 1 && saved <= 6) return Math.round(saved)
  if (card.type === 'CHART') return 2
  if (card.type === 'PLUGIN_WIDGET' && pluginWidgetConfig(card)?.size === 'large') return 2
  return 1
}

/** 插件卡片的配置存在 configJson（pluginId/instanceId/widgetId/size），解析失败返回 null */
export function pluginWidgetConfig(
  card: PanelCardDto,
): { pluginId: string; widgetId: string; instanceId: string; size: string } | null {
  if (!card.configJson) return null
  try {
    const parsed = JSON.parse(card.configJson) as {
      pluginId?: unknown
      instanceId?: unknown
      widgetId?: unknown
      size?: unknown
    }
    if (typeof parsed.pluginId !== 'string' || typeof parsed.widgetId !== 'string') return null
    return {
      pluginId: parsed.pluginId,
      widgetId: parsed.widgetId,
      instanceId:
        typeof parsed.instanceId === 'string' ? parsed.instanceId : (card.instanceId ?? ''),
      size: typeof parsed.size === 'string' ? parsed.size : 'small',
    }
  } catch {
    return null
  }
}
