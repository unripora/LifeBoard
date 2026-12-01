import { useEffect, useState } from 'react'
import { bridge } from '../bridge'
import { taskPollInterval, useBackgroundTasks } from '../store/backgroundTasks'
import { TaskListDialog } from './TaskListDialog'

/**
 * 任务指示环（S1）。
 *
 * 没任务时是一圈静止的细圆环，有任务时同尺寸旋转——两种状态直径与线宽一致，
 * 切换时不会跳尺寸。点击打开任务列表。
 *
 * 位置与 Compose 桌面壳一致：页签行右端。窄屏在底栏末尾，宽屏在侧栏底部。
 */
export function TaskIndicator() {
  const tasks = useBackgroundTasks((state) => state.tasks)
  const refresh = useBackgroundTasks((state) => state.refresh)
  const [open, setOpen] = useState(false)
  const running = tasks.filter((task) => task.running).length

  /** 请求取消：任务可能刚好结束，失败不需要弹错，刷新一次即可 */
  const cancel = async (taskId: number) => {
    try {
      await bridge.call('app.task.cancel', { taskId })
    } catch {
      // 忽略：下次轮询会把最新状态拉回来
    }
    await refresh()
  }

  // 运行中 1s、空闲 5s；页面隐藏时 store 内部会跳过刷新
  useEffect(() => {
    let cancelled = false
    let timer: number | undefined

    const tick = () => {
      if (cancelled) return
      void refresh().finally(() => {
        if (cancelled) return
        const current = useBackgroundTasks.getState().tasks
        timer = window.setTimeout(tick, taskPollInterval(current))
      })
    }

    tick()
    return () => {
      cancelled = true
      if (timer != null) window.clearTimeout(timer)
    }
  }, [refresh])

  return (
    <>
      <button
        className={`lb-taskring${running > 0 ? ' lb-taskring-running' : ''}`}
        onClick={() => setOpen(true)}
        aria-label={running > 0 ? `正在执行 ${running} 项任务` : '任务记录'}
        title={running > 0 ? `正在执行 ${running} 项任务` : '任务记录'}
      />
      {open && (
        <TaskListDialog
          tasks={tasks}
          onClose={() => setOpen(false)}
          onCancel={(taskId) => void cancel(taskId)}
        />
      )}
    </>
  )
}
