import { create } from 'zustand'
import { bridge } from '../bridge'
import type { RemindStatusDto } from '../bridge/types'

/**
 * 提醒自检页（S5）的共享缓存。
 *
 * 桥每次只回一条结果，执行日志由这里累积（最新在上，最多 30 条），
 * 与 Compose 版 `RemindTestViewModel` 的日志上限一致。
 */
interface RemindStore {
  data: RemindStatusDto | null
  ready: boolean
  error: string | null
  busy: boolean
  log: string[]
  load: () => Promise<void>
  refresh: () => Promise<void>
  create: (level: 'NONE' | 'WEAK' | 'STRONG') => Promise<boolean>
  trigger: (taskId: number) => Promise<boolean>
  clear: () => Promise<boolean>
}

let inflight: Promise<void> | null = null

export const useRemind = create<RemindStore>((set, get) => ({
  data: null,
  ready: false,
  error: null,
  busy: false,
  log: [],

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
      const result = await bridge.call('remind.status', undefined)
      set({ data: result, ready: true, error: null })
    } catch (error) {
      set({
        ready: true,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },

  async create(level) {
    return run({ action: 'create', level }, set, get)
  },

  async trigger(taskId) {
    return run({ action: 'trigger', taskId }, set, get)
  },

  async clear() {
    return run({ action: 'clear' }, set, get)
  },
}))

/** 统一的测试动作：置忙、记日志、回读状态 */
async function run(
  params: { action: string; level?: string; taskId?: number },
  set: (partial: Partial<RemindStore>) => void,
  get: () => RemindStore,
): Promise<boolean> {
  if (get().busy) return false
  set({ busy: true })
  try {
    const result = await bridge.call('remind.test', params)
    set({ log: [result.message, ...get().log].slice(0, 30) })
    await get().refresh()
    return result.ok
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    set({ log: [message, ...get().log].slice(0, 30) })
    return false
  } finally {
    set({ busy: false })
  }
}
