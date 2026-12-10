import type {
  WorkflowActionDto,
  WorkflowPluginOptionDto,
  WorkflowTriggerDto,
} from '../bridge/types'

/** 重复周期，值与 Kotlin `WorkflowTriggerDto` 常量一致 */
export const REPEAT_OPTIONS = [
  { value: 'ONCE', label: '只执行一次' },
  { value: 'DAILY', label: '每天' },
  { value: 'WORKDAY', label: '法定工作日' },
  { value: 'HOLIDAY', label: '法定节假日' },
  { value: 'CUSTOM_WEEKDAYS', label: '自定义星期' },
]

export const WEEKDAY_OPTIONS = [
  { value: 1, label: '一' },
  { value: 2, label: '二' },
  { value: 3, label: '三' },
  { value: 4, label: '四' },
  { value: 5, label: '五' },
  { value: 6, label: '六' },
  { value: 7, label: '日' },
]

export const REMIND_LEVELS = [
  { value: 0, label: '不提醒' },
  { value: 1, label: '弱提醒' },
  { value: 2, label: '强提醒' },
]

export const MATCH_MODES = [
  { value: 'ANY', label: '任一触发（或）' },
  { value: 'ALL', label: '全部触发（且）' },
]

/** 当日第几分钟 → HH:mm */
export function minuteToTime(minute: number): string {
  const m = Math.max(0, Math.min(24 * 60 - 1, minute))
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

/** HH:mm → 当日第几分钟；非法返回 null */
export function timeToMinute(text: string): number | null {
  const parts = text.split(':')
  if (parts.length !== 2) return null
  const hour = Number(parts[0])
  const minute = Number(parts[1])
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return hour * 60 + minute
}

/** 触发条件的一句话摘要 */
export function triggerSummary(
  trigger: WorkflowTriggerDto,
  jobNames: Record<number, string>,
): string {
  if (trigger.type === 'JOB_START') {
    return `当「${jobNames[trigger.refJobId] ?? '已删除的任务'}」开始`
  }
  if (trigger.type === 'JOB_END') {
    return `当「${jobNames[trigger.refJobId] ?? '已删除的任务'}」结束`
  }
  const repeat = REPEAT_OPTIONS.find((item) => item.value === trigger.repeatType)?.label ?? '每天'
  let text = `${minuteToTime(trigger.timeMinute)} · ${repeat}`
  if (trigger.repeatType === 'ONCE' && trigger.date) text = `${trigger.date} ${minuteToTime(trigger.timeMinute)}`
  if (trigger.repeatType === 'CUSTOM_WEEKDAYS' && trigger.weekdays.length > 0) {
    const days = trigger.weekdays
      .map((day) => WEEKDAY_OPTIONS.find((item) => item.value === day)?.label ?? '')
      .join('、')
    text = `${minuteToTime(trigger.timeMinute)} · 周${days}`
  }
  return text
}

/** 执行项的一句话摘要 */
export function actionSummary(
  action: WorkflowActionDto,
  plugins: WorkflowPluginOptionDto[],
): string {
  const name = plugins.find((item) => item.pluginId === action.pluginId)?.displayName
    || action.pluginId
    || '未选择插件'
  if (action.type === 'ACTION') {
    return `调用 ${name} · ${action.actionId || '未填动作'}`
  }
  return `同步 / 采集 ${name}`
}

/** 运行状态中文名 */
export function runStatusLabel(status: string): string {
  switch (status) {
    case 'RUNNING':
      return '执行中'
    case 'SUCCESS':
      return '成功'
    case 'FAILED':
      return '失败'
    default:
      return status
  }
}

/** 毫秒时间戳 → MM-dd HH:mm */
export function formatTimestamp(millis: number): string {
  if (!millis) return '—'
  const date = new Date(millis)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
