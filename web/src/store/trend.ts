import { create } from 'zustand'
import { bridge } from '../bridge'
import type { TrendPageDto } from '../bridge/types'

export type TrendRange = 'WEEK' | 'MONTH'

/**
 * 趋势页（S4）的共享缓存。
 *
 * 区间切换直接重拉 `trend.page`，不在前端缓存两份报表：
 * 数据最多 30 行，缓存反而会带来「改了任务但图表没更新」的困惑
 * （与 Compose 版 `TrendViewModel` 的策略一致）。
 */
interface TrendStore {
  range: TrendRange
  data: TrendPageDto | null
  loading: boolean
  error: string | null
  /** 切区间并重新取数；不传则刷新当前区间 */
  load: (range?: TrendRange) => Promise<void>
}

/** 请求序号：快速连点区间时只认最后一次响应，避免旧报表覆盖新选择 */
let requestSeq = 0

export const useTrend = create<TrendStore>((set, get) => ({
  range: 'WEEK',
  data: null,
  loading: false,
  error: null,

  async load(range) {
    const next = range ?? get().range
    const seq = ++requestSeq
    set({ range: next, loading: true, error: null })
    try {
      const result = await bridge.call('trend.page', { range: next })
      if (seq !== requestSeq) return
      set({ data: result, loading: false })
    } catch (error) {
      if (seq !== requestSeq) return
      set({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },
}))
