import { useEffect, useState, type ReactNode } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import type { ScheduleDto, TaskDto, WindowDto } from '../bridge/types'
import { Card, PageTitle } from '../components/Card'
import { useTasks } from '../store/tasks'

/** 档位的中文名，与 Kotlin `RemindLevel` 一一对应 */
const REMIND_LABELS: Record<string, string> = {
  NONE: '不提醒',
  WEAK: '弱提醒',
  STRONG: '强提醒',
}

/** 重复周期，顺序与 `RepeatType` 一致 */
const REPEAT_OPTIONS: { value: string; label: string }[] = [
  { value: 'DAILY', label: '每日' },
  { value: 'WEEKLY', label: '每周' },
  { value: 'MONTHLY', label: '每月' },
  { value: 'YEARLY', label: '每年' },
  { value: 'WORKDAY', label: '法定工作日' },
  { value: 'CUSTOM_WEEKDAYS', label: '自定义星期' },
]

const TIME_SOURCE_OPTIONS = [
  { value: 'FOLLOW_RULE', label: '跟随规则' },
  { value: 'INDEPENDENT', label: '自定义时间' },
]

const WEEKDAY_OPTIONS = [
  { value: 1, label: '一' },
  { value: 2, label: '二' },
  { value: 3, label: '三' },
  { value: 4, label: '四' },
  { value: 5, label: '五' },
  { value: 6, label: '六' },
  { value: 7, label: '日' },
]

/** 当日第几分钟 → HH:mm */
function minuteToTime(minute: number): string {
  const m = Math.max(0, Math.min(24 * 60, minute))
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

/** HH:mm → 当日第几分钟；非法返回 null */
function timeToMinute(text: string): number | null {
  const parts = text.split(':')
  if (parts.length !== 2) return null
  const hour = Number(parts[0])
  const minute = Number(parts[1])
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null
  if (hour < 0 || hour > 24 || minute < 0 || minute > 59) return null
  return Math.min(24 * 60, hour * 60 + minute)
}

/**
 * 任务编辑页（M5b-C）。
 *
 * 路由：`#/task/new`（id=0，取默认值）与 `#/task/:id`（读已有任务）。
 * 字段清单一比一对照 `TaskEditUiState`；保存校验由 Kotlin 侧给出文案，
 * 这里只在提交后展示返回的错误，不重复维护一份规则。
 */
export function TaskEditPage() {
  const { id: rawId } = useParams<{ id: string }>()
  const id = rawId ? Number(rawId) : 0
  const navigate = useNavigate()

  const task = useTasks((s) => s.task)
  const sources = useTasks((s) => s.sources)
  const rules = useTasks((s) => s.rules)
  const loading = useTasks((s) => s.loading)
  const saving = useTasks((s) => s.saving)
  const storeError = useTasks((s) => s.error)
  const loadTask = useTasks((s) => s.loadTask)
  const loadOptions = useTasks((s) => s.loadOptions)
  const saveTask = useTasks((s) => s.save)
  const removeTask = useTasks((s) => s.remove)

  const [draft, setDraft] = useState<TaskDto | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)

  useEffect(() => {
    void loadOptions()
  }, [loadOptions])

  useEffect(() => {
    setDraft(null)
    setError(null)
    void loadTask(Number.isFinite(id) ? id : 0)
  }, [id, loadTask])

  // 任务到货后拷入本地草稿：之后的所有输入只改草稿，取消即丢弃
  useEffect(() => {
    if (task && task.id === id) setDraft(task)
  }, [task, id])

  const back = () => navigate(-1)

  async function handleSave() {
    if (!draft || saving) return
    setError(null)
    try {
      await saveTask(draft)
      // 保存后回面板：直接打开编辑页时没有可回退的历史，navigate(-1) 会留在原地
      navigate('/panel')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  async function handleDelete() {
    if (!draft || draft.id === 0) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    const ok = await removeTask(draft.id)
    if (ok) back()
    else setError('删除失败：任务可能已被删除')
  }

  if (!draft) {
    return (
      <div>
        <PageTitle>{id === 0 ? '新建任务' : '编辑任务'}</PageTitle>
        <div className="lb-card-muted">{loading ? '正在读取任务…' : storeError ?? '任务不存在'}</div>
      </div>
    )
  }

  const selectedSource = sources.find((item) => item.sourceKey === draft.sourceKey)
  const buckets = selectedSource?.buckets ?? [{ name: draft.bucket, unit: '', label: draft.bucket }]
  const schedule = draft.schedule
  const showWeekdays = schedule.repeatType === 'WEEKLY' || schedule.repeatType === 'CUSTOM_WEEKDAYS'
  const showMonth = schedule.repeatType === 'MONTHLY' || schedule.repeatType === 'YEARLY'
  const showYear = schedule.repeatType === 'YEARLY'

  function patch(change: Partial<TaskDto>) {
    setDraft((current) => (current ? { ...current, ...change } : current))
  }

  function patchSchedule(change: Partial<ScheduleDto>) {
    setDraft((current) =>
      current ? { ...current, schedule: { ...current.schedule, ...change } } : current,
    )
  }

  function setSource(sourceKey: string) {
    const source = sources.find((item) => item.sourceKey === sourceKey)
    const allowed = source?.buckets ?? []
    const bucket = allowed.some((item) => item.name === draft!.bucket)
      ? draft!.bucket
      : allowed[0]?.name ?? draft!.bucket
    patch({ sourceKey, bucket })
  }

  function setRule(ruleId: number) {
    if (ruleId === 0) {
      patch({ ruleId: 0 })
      return
    }
    const rule = rules.flatMap((group) => group.rules).find((item) => item.id === ruleId)
    if (!rule) return
    // 与 Compose 一致：规则决定数据源与量纲，任务页不再单独配
    const source = sources.find((item) => item.sourceKey === rule.sourceName)
    patch({
      ruleId,
      sourceKey: source ? rule.sourceName : draft!.sourceKey,
      bucket: source ? rule.bucketName : draft!.bucket,
    })
  }

  function setWindow(index: number, change: Partial<WindowDto>) {
    const windows = schedule.windows.map((window, i) =>
      i === index ? { ...window, ...change } : window,
    )
    patchSchedule({ windows })
  }

  function addWindow() {
    patchSchedule({ windows: [...schedule.windows, { startMinute: 0, endMinute: 23 * 60 + 30 }] })
  }

  function removeWindow(index: number) {
    // 至少保留一个时段：空列表在判定里等价于全天，界面上会看不出原因
    if (schedule.windows.length <= 1) return
    patchSchedule({ windows: schedule.windows.filter((_, i) => i !== index) })
  }

  function toggleWeekday(day: number) {
    const next = schedule.weekdays.includes(day)
      ? schedule.weekdays.filter((item) => item !== day)
      : [...schedule.weekdays, day].sort((a, b) => a - b)
    patchSchedule({ weekdays: next })
  }

  const displayError = error ?? storeError

  return (
    <div>
      <PageTitle>{draft.id === 0 ? '新建任务' : '编辑任务'}</PageTitle>

      <Card>
        <div className="lb-taskform">
          <Field label="任务名称">
            <input
              className="lb-input"
              value={draft.title}
              placeholder="例如：读书 30 分钟"
              onChange={(e) => patch({ title: e.target.value })}
            />
          </Field>

          <Field label="数据源">
            <select className="lb-input" value={draft.sourceKey} onChange={(e) => setSource(e.target.value)}>
              {sources.length === 0 && <option value={draft.sourceKey}>{draft.sourceKey}</option>}
              {sources.map((source) => (
                <option key={source.sourceKey} value={source.sourceKey}>
                  {source.groupName} · {source.displayName}
                </option>
              ))}
            </select>
          </Field>

          <Field label="统计方式">
            <select
              className="lb-input"
              value={draft.bucket}
              onChange={(e) => patch({ bucket: e.target.value })}
            >
              {buckets.map((bucket) => (
                <option key={bucket.name} value={bucket.name}>
                  {bucket.label}
                  {bucket.unit ? `（${bucket.unit}）` : ''}
                </option>
              ))}
            </select>
          </Field>

          <div className="lb-taskform-pair">
            <Field label="达成阈值">
              <input
                className="lb-input"
                type="number"
                min={0}
                step="any"
                value={draft.threshold}
                onChange={(e) => patch({ threshold: Number(e.target.value) })}
              />
            </Field>
            <Field label="权重">
              <input
                className="lb-input"
                type="number"
                min={0}
                step="any"
                value={draft.weight}
                onChange={(e) => patch({ weight: Number(e.target.value) })}
              />
            </Field>
          </div>

          <div className="lb-taskform-pair">
            <Field label="未完成提醒">
              <select
                className="lb-input"
                value={draft.remindLevel}
                onChange={(e) => patch({ remindLevel: e.target.value })}
              >
                {Object.entries(REMIND_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="完成提醒">
              <select
                className="lb-input"
                value={draft.doneRemindLevel}
                onChange={(e) => patch({ doneRemindLevel: e.target.value })}
              >
                {Object.entries(REMIND_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          <div className="lb-taskform-pair">
            <Field label="提醒偏移（分钟，-60..60）">
              <input
                className="lb-input"
                type="number"
                min={-60}
                max={60}
                value={draft.windowOffsetMinutes}
                onChange={(e) => patch({ windowOffsetMinutes: Number(e.target.value) })}
              />
            </Field>
            <label className="lb-taskform-check">
              <input
                type="checkbox"
                checked={draft.doneToastEnabled}
                onChange={(e) => patch({ doneToastEnabled: e.target.checked })}
              />
              完成时弹应用内浮窗
            </label>
          </div>

          <Field label="关联采集规则">
            <select className="lb-input" value={draft.ruleId} onChange={(e) => setRule(Number(e.target.value))}>
              <option value={0}>不关联规则</option>
              {rules.map((group) => (
                <optgroup key={group.packageName} label={group.appLabel}>
                  {group.rules.map((rule) => (
                    <option key={rule.id} value={rule.id}>
                      {rule.summary}
                      {rule.keywords ? ` · ${rule.keywords}` : ''}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </Field>

          <Field label="时间来源">
            <select
              className="lb-input"
              value={draft.timeSource}
              onChange={(e) => patch({ timeSource: e.target.value })}
            >
              {TIME_SOURCE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </Field>

          <Field label="检测时段">
            <div className="lb-windowlist">
              {schedule.windows.map((window, index) => (
                <div className="lb-windowrow" key={index}>
                  <input
                    className="lb-input"
                    type="time"
                    value={minuteToTime(window.startMinute)}
                    onChange={(e) => {
                      const value = timeToMinute(e.target.value)
                      if (value != null) setWindow(index, { startMinute: value })
                    }}
                  />
                  <span className="lb-card-muted">至</span>
                  <input
                    className="lb-input"
                    type="time"
                    value={minuteToTime(window.endMinute)}
                    onChange={(e) => {
                      const value = timeToMinute(e.target.value)
                      if (value != null) setWindow(index, { endMinute: value })
                    }}
                  />
                  <button
                    className="lb-btn lb-btn-danger"
                    disabled={schedule.windows.length <= 1}
                    onClick={() => removeWindow(index)}
                  >
                    删除
                  </button>
                </div>
              ))}
              <button className="lb-btn" onClick={addWindow}>
                ＋ 添加时段
              </button>
            </div>
          </Field>

          <div className="lb-taskform-pair">
            <Field label="生效开始日期">
              <input
                className="lb-input"
                type="date"
                value={schedule.startDate}
                onChange={(e) => patchSchedule({ startDate: e.target.value })}
              />
            </Field>
            <Field label="生效结束日期">
              <input
                className="lb-input"
                type="date"
                value={schedule.endDate}
                onChange={(e) => patchSchedule({ endDate: e.target.value })}
              />
            </Field>
          </div>

          <Field label="重复周期">
            <select
              className="lb-input"
              value={schedule.repeatType}
              onChange={(e) => patchSchedule({ repeatType: e.target.value })}
            >
              {REPEAT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </Field>

          {showWeekdays && (
            <Field label="生效星期">
              <div className="lb-weekdays">
                {WEEKDAY_OPTIONS.map((day) => (
                  <label key={day.value} className="lb-taskform-check">
                    <input
                      type="checkbox"
                      checked={schedule.weekdays.includes(day.value)}
                      onChange={() => toggleWeekday(day.value)}
                    />
                    周{day.label}
                  </label>
                ))}
              </div>
            </Field>
          )}

          {showMonth && (
            <div className="lb-taskform-pair">
              <Field label={showYear ? '生效月份' : '生效日期'}>
                {showYear ? (
                  <input
                    className="lb-input"
                    type="number"
                    min={1}
                    max={12}
                    value={schedule.anchorMonth}
                    onChange={(e) => patchSchedule({ anchorMonth: Number(e.target.value) })}
                  />
                ) : (
                  <input
                    className="lb-input"
                    type="number"
                    min={1}
                    max={31}
                    value={schedule.anchorDay}
                    onChange={(e) => patchSchedule({ anchorDay: Number(e.target.value) })}
                  />
                )}
              </Field>
              {showYear && (
                <Field label="生效日">
                  <input
                    className="lb-input"
                    type="number"
                    min={1}
                    max={31}
                    value={schedule.anchorDay}
                    onChange={(e) => patchSchedule({ anchorDay: Number(e.target.value) })}
                  />
                </Field>
              )}
            </div>
          )}

          <label className="lb-taskform-check">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => patch({ enabled: e.target.checked })}
            />
            启用这个任务
          </label>

          {displayError && <div className="lb-form-error">{displayError}</div>}

          <div className="lb-taskform-actions">
            <button className="lb-btn lb-btn-primary" disabled={saving} onClick={() => void handleSave()}>
              {saving ? '保存中…' : '保存'}
            </button>
            <button className="lb-btn" onClick={back}>
              取消
            </button>
            {draft.id !== 0 && (
              <button className="lb-btn lb-btn-danger" onClick={() => void handleDelete()}>
                {confirmDelete ? '确认删除' : '删除任务'}
              </button>
            )}
          </div>
        </div>
      </Card>
    </div>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="lb-taskform-field">
      <span className="lb-taskform-label">{label}</span>
      {children}
    </label>
  )
}
