import { create } from 'zustand'
import { bridge } from '../bridge'
import type { ChartCardDataDto } from '../bridge/types'

/**
 * 当前页签的图表读数（M5b-D）。
 *
 * 与 `panel.overview` 分开取：图表要读整段时间窗，比一次汇总重得多，
 * 页签里没有图表卡时不该为它多读一遍库。切页签时整体替换，避免上一页的卡串到这一页。
 *
 * 写操作（加卡、改配置）由 `panels.ts` 落库；面板页在卡片列表变化后
 * 重新调用这里的 `refresh`，读数始终以宿主返回为准。
 */
interface ChartsStore {
  tabId: string | null
  data: Record<string, ChartCardDataDto>
  loading: boolean
  error: string | null
  load: (tabId: string) => Promise<void>
  refresh: (tabId: string) => Promise<void>
}

export const useCharts = create<ChartsStore>((set, get) => ({
  tabId: null,
  data: {},
  loading: false,
  error: null,

  async load(tabId) {
    // 同一页签已读过且上次成功就不再读；失败过允许重试
    if (get().tabId === tabId && !get().error) return
    await get().refresh(tabId)
  },

  async refresh(tabId) {
    set({ loading: true })
    try {
      const result = await bridge.call('panel.chart.data', { tabId })
      set({ tabId, data: result, loading: false, error: null })
    } catch (error) {
      set({
        tabId,
        data: {},
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },
}))
