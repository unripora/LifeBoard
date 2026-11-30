import { create } from 'zustand'
import { bridge } from '../bridge'
import type { RuleGroupDto, TaskDto, TaskSourceDto } from '../bridge/types'
import { usePanels } from './panels'

/**
 * 任务编辑与任务交互的共享状态（M5b-C）。
 *
 * 任务详情只在编辑页用，数据源/规则候选也是这样；但待办卡上的
 * 完成、停用、删除与得分卡的「重新判定」也要走同一套调用，
 * 所以把动作收在这里，组件只负责触发，写完后统一刷新面板读数。
 *
 * 所有写操作成功都重拉 `panel.list` 与当前页签的 `panel.overview`：
 * 任务标题、权重、启用状态都会改变卡片内容，只在本地改状态会与库不一致。
 */
interface TasksStore {
  task: TaskDto | null
  sources: TaskSourceDto[]
  rules: RuleGroupDto[]
  loading: boolean
  saving: boolean
  error: string | null
  loadTask: (taskId: number) => Promise<void>
  loadOptions: () => Promise<void>
  /** 保存成功返回任务 id；失败抛出带原因的错误，由页面展示 */
  save: (dto: TaskDto) => Promise<number>
  remove: (taskId: number) => Promise<boolean>
  setEnabled: (taskId: number, enabled: boolean) => Promise<boolean>
  markDone: (taskId: number) => Promise<{ ok: boolean; message: string | null }>
  reevaluate: () => Promise<number>
}

/** 写操作后刷新面板：布局列表与当前页签读数 */
async function refreshPanels() {
  const panels = usePanels.getState()
  await panels.refresh()
  if (panels.overviewTabId) await panels.refreshOverview(panels.overviewTabId)
}

export const useTasks = create<TasksStore>((set, get) => ({
  task: null,
  sources: [],
  rules: [],
  loading: false,
  saving: false,
  error: null,

  async loadTask(taskId) {
    set({ loading: true, error: null })
    try {
      const task = await bridge.call('panel.task.get', { taskId })
      set({ task, loading: false })
    } catch (error) {
      set({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },

  async loadOptions() {
    // 候选不随任务变化，取过一次就够；失败时保留空列表让表单仍可打开
    if (get().sources.length > 0 && get().rules.length > 0) return
    try {
      const [sources, rules] = await Promise.all([
        bridge.call('panel.task.sources', undefined),
        bridge.call('panel.rule.list', undefined),
      ])
      set({ sources, rules })
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) })
    }
  },

  async save(dto) {
    set({ saving: true, error: null })
    try {
      const { taskId } = await bridge.call('panel.task.save', { task: dto })
      set({ saving: false, task: { ...dto, id: taskId } })
      await refreshPanels()
      return taskId
    } catch (error) {
      set({ saving: false })
      throw error
    }
  },

  async remove(taskId) {
    const ok = await bridge.call('panel.task.delete', { taskId })
    if (ok) await refreshPanels()
    return ok
  },

  async setEnabled(taskId, enabled) {
    const ok = await bridge.call('panel.task.enabled', { taskId, enabled })
    if (ok) await refreshPanels()
    return ok
  },

  async markDone(taskId) {
    const result = await bridge.call('panel.task.markDone', { taskId })
    if (result.ok) await refreshPanels()
    return result
  },

  async reevaluate() {
    const { count } = await bridge.call('panel.task.reevaluate', undefined)
    await refreshPanels()
    return count
  },
}))
