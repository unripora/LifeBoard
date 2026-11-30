import { create } from 'zustand'
import { bridge } from '../bridge'
import type { PluginWebPageDto } from '../bridge/types'

/**
 * 插件网页入口缓存（M7）。
 *
 * 一张页签里同一个插件的多张卡共用一次 `plugin.web.page`：
 * 页面 HTML 动辄几十 KB，按卡各拉一次没有意义。`checked` 用来区分
 * 「还没问」与「问了但没有网页入口」，后者才回落到节点协议。
 */
interface PluginWebStore {
  pages: Record<string, PluginWebPageDto | null>
  checked: Record<string, boolean>
  errors: Record<string, string | null>
  load: (pluginId: string) => Promise<void>
  reset: () => void
}

export const usePluginWeb = create<PluginWebStore>((set, get) => ({
  pages: {},
  checked: {},
  errors: {},

  async load(pluginId) {
    if (!pluginId) return
    if (get().checked[pluginId]) return
    try {
      const page = await bridge.call('plugin.web.page', { pluginId })
      set((state) => ({
        pages: { ...state.pages, [pluginId]: page },
        checked: { ...state.checked, [pluginId]: true },
        errors: { ...state.errors, [pluginId]: null },
      }))
    } catch (error) {
      set((state) => ({
        pages: { ...state.pages, [pluginId]: null },
        checked: { ...state.checked, [pluginId]: true },
        errors: {
          ...state.errors,
          [pluginId]: error instanceof Error ? error.message : String(error),
        },
      }))
    }
  },

  reset() {
    set({ pages: {}, checked: {}, errors: {} })
  },
}))
