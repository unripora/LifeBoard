import { create } from 'zustand'
import { bridge } from '../bridge'
import type {
  WorkflowJobDto,
  WorkflowPageDto,
  WorkflowRunResultDto,
  WorkflowSaveResultDto,
} from '../bridge/types'

/**
 * 任务编排的共享缓存。
 *
 * 与规则页一样：列表、最近运行与可选插件都由 `workflow.page` 一次给全，
 * 写操作落库后统一重拉，不在前端模拟触发组合与执行结果。
 */
interface WorkflowStore {
  data: WorkflowPageDto | null
  ready: boolean
  error: string | null
  load: () => Promise<void>
  refresh: () => Promise<void>
  get: (id: number) => Promise<WorkflowJobDto | null>
  save: (job: WorkflowJobDto) => Promise<WorkflowSaveResultDto>
  remove: (id: number) => Promise<boolean>
  setEnabled: (id: number, enabled: boolean) => Promise<boolean>
  run: (id: number) => Promise<WorkflowRunResultDto>
}

let inflight: Promise<void> | null = null

export const useWorkflow = create<WorkflowStore>((set, get) => ({
  data: null,
  ready: false,
  error: null,

  async load() {
    if (get().ready && !get().error) return
    if (inflight) return inflight
    inflight = get().refresh().finally(() => {
      inflight = null
    })
    return inflight
  },

  async refresh() {
    try {
      const result = await bridge.call('workflow.page', undefined)
      set({ data: result, ready: true, error: null })
    } catch (error) {
      set({
        ready: true,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },

  get(id) {
    return bridge.call('workflow.get', { id })
  },

  async save(job) {
    const result = await bridge.call('workflow.save', { job })
    if (result.ok) await get().refresh()
    return result
  },

  async remove(id) {
    const ok = await bridge.call('workflow.delete', { id })
    if (ok) await get().refresh()
    return ok
  },

  async setEnabled(id, enabled) {
    const ok = await bridge.call('workflow.enabled', { id, enabled })
    if (ok) await get().refresh()
    return ok
  },

  async run(id) {
    const result = await bridge.call('workflow.run', { id })
    await get().refresh()
    return result
  },
}))
