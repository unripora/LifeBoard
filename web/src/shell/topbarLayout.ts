import { bridge } from '../bridge'

/**
 * 顶栏卡片的布局与偏好。
 *
 * 顶栏由宿主内置项（内存、今日得分）与插件 `headerUi` 卡片共同组成，
 * 用户可拖动排序、固定（排在未固定项之前且不参与拖动）、隐藏。
 * 只存布局，不存卡片内容——数据仍由各自来源刷新。
 */

export const TOPBAR_LAYOUT_KEY = 'web.topbar.layout'
export const MEMORY_ITEM_ID = 'system:memory'
export const SCORE_ITEM_ID = 'system:score'

export interface TopbarItem {
  id: string
  /** 固定：总排在未固定项之前，且不参与拖拽 */
  pinned: boolean
  hidden: boolean
}

/**
 * 插件卡片的稳定 id，与后端返回的 pluginId + cardId + instanceId 对应。
 *
 * 默认实例仍用旧格式，升级前保存的布局因此不会失效；
 * 新账号追加 `@<instanceId>`，同一插件的不同账号各自独立排序。
 */
export function pluginItemId(pluginId: string, cardId: string, instanceId = ''): string {
  const base = `plugin:${pluginId}:${cardId}`
  return instanceId ? `${base}@${instanceId}` : base
}

export function defaultTopbarLayout(): TopbarItem[] {
  return [
    { id: MEMORY_ITEM_ID, pinned: false, hidden: false },
    { id: SCORE_ITEM_ID, pinned: false, hidden: false },
  ]
}

/** 读布局；没有或损坏时回默认。失败不抛错，顶栏不能因此空掉 */
export async function loadTopbarLayout(): Promise<TopbarItem[]> {
  try {
    const raw = await bridge.call('settings.get', { key: TOPBAR_LAYOUT_KEY })
    const parsed = parseLayout(raw)
    if (parsed) return parsed
  } catch {
    // 忽略：回默认布局
  }
  return defaultTopbarLayout()
}

/** 写布局；失败静默，下次操作会再写一遍 */
export async function saveTopbarLayout(items: TopbarItem[]): Promise<void> {
  try {
    await bridge.call('settings.set', {
      key: TOPBAR_LAYOUT_KEY,
      value: JSON.stringify(items),
    })
  } catch {
    // 忽略
  }
}

function parseLayout(raw: string | null): TopbarItem[] | null {
  if (!raw) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) return null
    const items: TopbarItem[] = []
    for (const entry of value) {
      if (!entry || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      if (typeof record.id !== 'string' || record.id.length === 0) continue
      items.push({
        id: record.id,
        pinned: record.pinned === true,
        hidden: record.hidden === true,
      })
    }
    return items.length > 0 ? items : null
  } catch {
    return null
  }
}

/**
 * 把已保存的布局对齐到当前存在的卡片 id。
 *
 * 顺序以保存值为准；新增的 id 追加到末尾（默认不固定、不隐藏），
 * 已经不存在的 id 直接丢弃，避免插件卸载后留下脏数据。
 */
export function reconcileTopbarLayout(saved: TopbarItem[], ids: string[]): TopbarItem[] {
  const known = new Set(saved.map((item) => item.id))
  const layout = saved.filter((item) => ids.includes(item.id))
  for (const id of ids) {
    if (!known.has(id)) layout.push({ id, pinned: false, hidden: false })
  }
  return layout
}

/** 渲染顺序：固定项在前，其余按布局顺序 */
export function orderTopbarItems(items: TopbarItem[]): TopbarItem[] {
  return [...items.filter((item) => item.pinned), ...items.filter((item) => !item.pinned)]
}
