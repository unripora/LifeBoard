import { create } from 'zustand'
import { bridge } from '../bridge'
import type { BackgroundTaskDto } from '../bridge/types'

/**
 * 后台任务快照（S1）。
 *
 * ## 为什么轮询而不是事件推送
 *
 * 任务进度是「有 / 没有」这种粗粒度状态，且任务数量很少。为它单独拉一条
 * 宿主 → 前端的事件通道，要改 `TaskCenter`、桥层与两个壳；而轮询只需一个
 * 只读方法。运行中 1s 一次、空闲 2s 一次：空闲周期不能太长，
 * 否则用户点「同步」后要等好几秒才看到任务环开始转，像是没反应。
 *
 * 页面隐藏时跳过刷新：后台标签页不需要动效，省下的唤醒留给真正的前台。
 */
interface BackgroundTasksStore {
  tasks: BackgroundTaskDto[]
  error: string | null
  refresh: () => Promise<void>
}

export const useBackgroundTasks = create<BackgroundTasksStore>((set) => ({
  tasks: [],
  error: null,

  async refresh() {
    if (typeof document !== 'undefined' && document.hidden) return
    try {
      const result = await bridge.call('app.tasks', undefined)
      set({ tasks: result.tasks, error: null })
    } catch (error) {
      // 任务环是辅助信息：读失败只记错误，不清空已有列表，
      // 否则一次瞬时失败会让「正在同步」凭空消失
      set({ error: error instanceof Error ? error.message : String(error) })
    }
  },
}))

/** 有任务在跑时用短周期，否则 2s 一次，保证新任务很快被看见 */
export function taskPollInterval(tasks: BackgroundTaskDto[]): number {
  return tasks.some((task) => task.running) ? 1000 : 2000
}
