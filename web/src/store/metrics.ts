import { create } from 'zustand'
import { bridge } from '../bridge'
import type { MetricsPageDto } from '../bridge/types'

/**
 * 指标页（S5）的共享缓存。
 *
 * 分组、排序与当天读数都由 `metrics.page` 一次给出；新建自定义指标落库后
 * 统一重拉，避免在前端模拟分组与排序（与「添加指标卡」的口径必须一致）。
 */
interface MetricsStore {
  data: MetricsPageDto | null
  ready: boolean
  error: string | null
  load: () => Promise<void>
  refresh: () => Promise<void>
  create: (name: string, bucket: string) => Promise<boolean>
}

let inflight: Promise<void> | null = null

export const useMetrics = create<MetricsStore>((set, get) => ({
  data: null,
  ready: false,
  error: null,

  async load() {
    if (get().ready && !get().error) return
    if (inflight) return inflight
    inflight = get()
      .refresh()
      .finally(() => {
        inflight = null
      })
    return inflight
  },

  async refresh() {
    try {
      const result = await bridge.call('metrics.page', undefined)
      set({ data: result, ready: true, error: null })
    } catch (error) {
      set({
        ready: true,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },

  async create(name, bucket) {
    const ok = await bridge.call('metrics.create', { name, bucket })
    if (ok) await get().refresh()
    return ok
  },
}))
