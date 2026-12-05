import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { useLocation } from 'react-router-dom'
import { bridge } from '../bridge'
import { taskPollInterval, useBackgroundTasks } from '../store/backgroundTasks'
import { TaskListDialog } from './TaskListDialog'

/**
 * 任务指示环（S1）。
 *
 * 没任务时是一圈静止的细圆环，有任务时同尺寸旋转——两种状态直径与线宽一致，
 * 切换时不会跳尺寸。点击打开任务列表。
 *
 * 列表是**贴侧栏的浮层**，不是居中模态：
 * - 打开时加一层透明 click-catcher，点击外部关闭，同时挡住插件 iframe 吞事件；
 * - 不改变尺寸、不随侧栏折叠动画变形；
 * - Esc / 路由切换关闭，焦点回到任务圈。
 */
export function TaskIndicator() {
  const tasks = useBackgroundTasks((state) => state.tasks)
  const refresh = useBackgroundTasks((state) => state.refresh)
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<CSSProperties>({})
  const triggerRef = useRef<HTMLButtonElement>(null)
  const location = useLocation()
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

  const close = useCallback(() => {
    setOpen(false)
    requestAnimationFrame(() => triggerRef.current?.focus())
  }, [])

  /** 浮层固定定位，不参与导航布局，因此侧栏展开/收起或顶部 tabs 都不会拉伸它 */
  const updatePosition = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    // 任务环在顶部（Android 顶部 tabs）时，浮层向下展开
    const nearTop = rect.top < window.innerHeight / 2
    if (nearTop) {
      setPosition({
        left: 8,
        right: 8,
        top: rect.bottom + 8,
      })
      return
    }
    const narrow = window.innerWidth < 840
    if (narrow) {
      setPosition({
        left: 8,
        right: 8,
        bottom: Math.max(8, window.innerHeight - rect.top + 8),
      })
      return
    }
    const width = 360
    setPosition({
      left: Math.max(8, Math.min(rect.right + 12, window.innerWidth - width - 12)),
      bottom: Math.max(12, window.innerHeight - rect.bottom),
      width,
    })
  }, [])

  useEffect(() => {
    if (!open) return
    updatePosition()
    window.addEventListener('resize', updatePosition)
    return () => window.removeEventListener('resize', updatePosition)
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, close])

  useEffect(() => {
    if (open) close()
  }, [location.pathname]) // eslint-disable-line react-hooks/exhaustive-deps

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
        ref={triggerRef}
        className={`lb-taskring${running > 0 ? ' lb-taskring-running' : ''}`}
        onClick={() => setOpen((value) => !value)}
        aria-label={running > 0 ? `正在执行 ${running} 项任务` : '任务记录'}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={running > 0 ? `正在执行 ${running} 项任务` : '任务记录'}
      />
      {open &&
        createPortal(
          <>
            <div className="lb-taskpanel-catcher" onPointerDown={close} aria-hidden="true" />
            <div className="lb-taskpanel" style={position}>
              <TaskListDialog
                tasks={tasks}
                onClose={close}
                onCancel={(taskId) => void cancel(taskId)}
              />
            </div>
          </>,
          document.body,
        )}
    </>
  )
}
