import { create } from 'zustand'
import { bridge } from '../bridge'

/** 页签图标与顶栏/通知外观偏好的设置键 */
const KEY_TAB_ICONS = 'web.tab.icons'

export type IconRef = string

interface ChromeStore {
  /** tabId → `builtin:<name>` 或 SVG data URI */
  tabIcons: Record<string, IconRef>
  ready: boolean
  load: () => Promise<void>
  setTabIcon: (tabId: string, icon: IconRef | null) => void
}

function parseIcons(raw: string | null): Record<string, IconRef> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, IconRef> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

export const useChrome = create<ChromeStore>((set, get) => ({
  tabIcons: {},
  ready: false,

  async load() {
    if (get().ready) return
    try {
      const raw = await bridge.call('settings.get', { key: KEY_TAB_ICONS })
      set({ tabIcons: parseIcons(raw), ready: true })
    } catch {
      set({ ready: true })
    }
  },

  setTabIcon(tabId, icon) {
    const previous = get().tabIcons
    const next = { ...previous }
    if (icon) next[tabId] = icon
    else delete next[tabId]
    set({ tabIcons: next })
    const value = JSON.stringify(next)
    bridge.call('settings.set', { key: KEY_TAB_ICONS, value }).catch(() => {
      // 写失败回滚，避免界面显示一个实际没保存的图标
      set({ tabIcons: previous })
    })
  },
}))
