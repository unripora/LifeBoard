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

/** 请求序号：只有最新一次 `refresh` 的响应能落进 store */
let requestSeq = 0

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
    // 发起时就记下目标页签并递增序号：快速切页签时旧页签晚到的响应直接丢弃，
    // 不会把 tabId 改回旧页签。换页签时先清空上一页读数，避免串页。
    const seq = ++requestSeq
    if (get().tabId !== tabId) {
      set({ tabId, data: {}, loading: true, error: null })
    } else {
      set({ loading: true })
    }
    try {
      const result = await bridge.call('panel.chart.data', { tabId })
      if (seq !== requestSeq) return
      set({ tabId, data: result, loading: false, error: null })
    } catch (error) {
      if (seq !== requestSeq) return
      // 同页刷新失败保留上次读数；切页时已在请求发起处清空，不会串页。
      set({
        tabId,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },
}))
