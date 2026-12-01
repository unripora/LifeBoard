import type { BackgroundTaskDto } from '../bridge/types'

/**
 * 任务列表弹窗（S1）。
 *
 * 与 Compose 版同序：进行中的在上并带旋转圈，已完成的按时间倒序跟在后面。
 * 空列表时给一句话，而不是弹一个空白框。
 */
export function TaskListDialog({
  tasks,
  onClose,
  onCancel,
}: {
  tasks: BackgroundTaskDto[]
  onClose: () => void
  /** 运行中的任务可请求取消；任务在下一个检查点退出 */
  onCancel?: (taskId: number) => void
}) {
  const running = tasks.filter((task) => task.running)
  const finished = tasks.filter((task) => !task.running)

  return (
    <div className="lb-modal" role="dialog" aria-modal="true" aria-label="任务记录" onClick={onClose}>
      <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
        <div className="lb-modal-head">
          <strong>{running.length === 0 ? '任务记录' : `正在执行 ${running.length} 项`}</strong>
          <button className="lb-btn lb-btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>

        {tasks.length === 0 ? (
          <div className="lb-hint">
            还没有执行过任务。同步插件、导入数据时这里会显示进度。
          </div>
        ) : (
          <div className="lb-bgtask-list">
            {running.map((task) => (
              <TaskRow key={task.id} task={task} onCancel={onCancel} />
            ))}
            {running.length > 0 && finished.length > 0 && (
              <div className="lb-bgtask-divider">最近完成</div>
            )}
            {finished.map((task) => (
              <TaskRow key={task.id} task={task} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/** 一行任务：状态点 + 标题 + 时间，失败时补一行原因 */
function TaskRow({
  task,
  onCancel,
}: {
  task: BackgroundTaskDto
  onCancel?: (taskId: number) => void
}) {
  const status = task.running ? 'running' : task.error ? 'error' : 'done'
  return (
    <div className="lb-bgtask">
      <span className={`lb-bgtask-dot lb-bgtask-dot-${status}`} />
      <div className="lb-bgtask-main">
        <div className="lb-bgtask-title">{task.title}</div>
        {task.detail && <div className="lb-hint">{task.detail}</div>}
        <div className="lb-hint">{timeText(task)}</div>
        {task.error && <div className="lb-form-error">{task.error}</div>}
      </div>
      {task.running && onCancel && (
        <button className="lb-btn lb-btn-ghost" onClick={() => onCancel(task.id)}>
          取消
        </button>
      )}
      {task.running && <span className="lb-bgtask-spinner" aria-label="进行中" />}
    </div>
  )
}

/**
 * 「刚刚完成 / 3 分钟前完成 / 2 天前完成」。
 *
 * 一天以前只给时刻看不出是哪天，所以用天数而不是时间点。
 */
function timeText(task: BackgroundTaskDto): string {
  if (task.running) return '进行中'
  if (task.finishedAt == null) return ''
  const minutes = Math.max(0, Math.floor((Date.now() - task.finishedAt) / 60000))
  if (minutes < 1) return '刚刚完成'
  if (minutes < 60) return `${minutes} 分钟前完成`
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)} 小时前完成`
  return `${Math.floor(minutes / (60 * 24))} 天前完成`
}
