import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import type {
  WorkflowActionDto,
  WorkflowJobDto,
  WorkflowPluginOptionDto,
  WorkflowTriggerDto,
} from '../bridge/types'
import { Card, PageTitle } from '../components/Card'
import { useWorkflow } from '../store/workflows'
import {
  MATCH_MODES,
  REMIND_LEVELS,
  REPEAT_OPTIONS,
  WEEKDAY_OPTIONS,
  minuteToTime,
  timeToMinute,
} from './workflowText'

const TRIGGER_TYPES = [
  { value: 'TIME', label: '指定时间' },
  { value: 'JOB_START', label: '某个任务开始' },
  { value: 'JOB_END', label: '某个任务结束' },
]

function todayText(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function defaultTrigger(): WorkflowTriggerDto {
  return {
    id: 1,
    type: 'TIME',
    timeMinute: 480,
    repeatType: 'DAILY',
    weekdays: [],
    date: todayText(),
    refJobId: 0,
  }
}

function defaultJob(plugins: WorkflowPluginOptionDto[]): WorkflowJobDto {
  const plugin = plugins[0]
  return {
    id: 0,
    name: '',
    enabled: true,
    matchMode: 'ANY',
    triggers: [defaultTrigger()],
    actions: [
      {
        type: 'COLLECT',
        pluginId: plugin?.pluginId ?? '',
        instanceId: plugin?.instances[0]?.instanceId ?? '',
        actionId: '',
        value: '',
        title: '',
      },
    ],
    remindLevel: 1,
    finishRemindLevel: 0,
  }
}

/**
 * 编排任务编辑页。
 *
 * 触发与执行都是数组：触发侧支持「或/且」，执行侧严格按顺序串行。
 * 校验文案统一由 Rust 给出，这里只做交互与提交，不维护第二份规则。
 */
export function WorkflowEditPage() {
  const { id: rawId } = useParams<{ id: string }>()
  const id = rawId ? Number(rawId) : 0
  const navigate = useNavigate()

  // 编辑页每次进入都重拉：刚装好/覆盖过插件时，动作目录会变，
  // 只用缓存会让「调用插件动作」拿不到新声明的动作。
  const refresh = useWorkflow((s) => s.refresh)
  const save = useWorkflow((s) => s.save)
  const get = useWorkflow((s) => s.get)
  const data = useWorkflow((s) => s.data)

  const [draft, setDraft] = useState<WorkflowJobDto | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    void (async () => {
      setLoading(true)
      setError(null)
      try {
        await refresh()
        const state = useWorkflow.getState()
        if (id > 0) {
          const job = await get(id)
          if (!alive) return
          if (!job) {
            setError('任务不存在，可能已被删除')
          } else {
            setDraft(job)
          }
        } else {
          setDraft(defaultJob(state.data?.plugins ?? []))
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      } finally {
        // 不用 alive 守卫 loading：卸载后 setState 在 React 18 是无害 no-op，
        // 但漏掉这里会让页面永久停在「正在读取」。
        setLoading(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [id, refresh, get])

  if (loading) return <div className="lb-card-muted">正在读取任务…</div>
  if (error && !draft) return <div className="lb-form-error">{error}</div>
  if (!draft) return <div className="lb-card-muted">任务不存在。</div>

  const plugins = data?.plugins ?? []
  const jobs = (data?.jobs ?? []).filter((job) => job.id !== draft.id)

  function patch(update: Partial<WorkflowJobDto>) {
    setDraft((current) => (current ? { ...current, ...update } : current))
  }

  function patchTrigger(index: number, update: Partial<WorkflowTriggerDto>) {
    if (!draft) return
    const triggers = draft.triggers.map((trigger, i) =>
      i === index ? { ...trigger, ...update } : trigger,
    )
    patch({ triggers })
  }

  function patchAction(index: number, update: Partial<WorkflowActionDto>) {
    if (!draft) return
    const actions = draft.actions.map((action, i) =>
      i === index ? { ...action, ...update } : action,
    )
    patch({ actions })
  }

  function changeTriggerType(index: number, type: string) {
    if (type === 'TIME') {
      patchTrigger(index, { type, timeMinute: 480, repeatType: 'DAILY', refJobId: 0 })
    } else {
      patchTrigger(index, { type, refJobId: jobs[0]?.id ?? 0 })
    }
  }

  function changeActionPlugin(index: number, pluginId: string) {
    const plugin = plugins.find((item) => item.pluginId === pluginId)
    patchAction(index, {
      pluginId,
      instanceId: plugin?.instances[0]?.instanceId ?? '',
      actionId: plugin?.actions[0]?.id ?? '',
    })
  }

  function moveAction(index: number, delta: number) {
    if (!draft) return
    const target = index + delta
    if (target < 0 || target >= draft.actions.length) return
    const actions = [...draft.actions]
    const [item] = actions.splice(index, 1)
    actions.splice(target, 0, item)
    patch({ actions })
  }

  async function submit() {
    if (saving || !draft) return
    const current = draft
    setSaving(true)
    setError(null)
    try {
      const result = await save({ ...current, name: current.name.trim() })
      if (result.ok) {
        navigate('/tasks')
      } else {
        setError(result.message || '保存失败')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <PageTitle>{id > 0 ? '编辑任务' : '新建任务'}</PageTitle>

      <Card>
        <div className="lb-section-heading lb-mb-2">基本信息</div>
        <label className="lb-field">
          <span>任务名称</span>
          <input
            className="lb-input"
            value={draft.name}
            placeholder="例如：每天 08:00 采集并同步记账"
            onChange={(e) => patch({ name: e.target.value })}
          />
        </label>
        <div className="lb-row lb-mt-2">
          <label className="lb-row">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => patch({ enabled: e.target.checked })}
            />
            <span>启用这个任务</span>
          </label>
        </div>
      </Card>

      <Card>
        <div className="lb-row lb-mb-2">
          <div className="lb-section-heading lb-grow">触发条件</div>
          <button
            className="lb-btn"
            onClick={() => {
              const nextId = draft.triggers.reduce((max, t) => Math.max(max, t.id), 0) + 1
              patch({ triggers: [...draft.triggers, { ...defaultTrigger(), id: nextId }] })
            }}
          >
            ＋ 添加触发
          </button>
        </div>

        {draft.triggers.length > 1 && (
          <label className="lb-field lb-mb-2">
            <span>触发组合</span>
            <select
              className="lb-input"
              value={draft.matchMode}
              onChange={(e) => patch({ matchMode: e.target.value })}
            >
              {MATCH_MODES.map((mode) => (
                <option key={mode.value} value={mode.value}>
                  {mode.label}
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="lb-stack">
          {draft.triggers.map((trigger, index) => (
            <div key={`trigger-${index}`} className="lb-stack-2">
              <div className="lb-row">
                <select
                  className="lb-input lb-grow"
                  value={trigger.type}
                  onChange={(e) => changeTriggerType(index, e.target.value)}
                >
                  {TRIGGER_TYPES.map((type) => (
                    <option key={type.value} value={type.value}>
                      {type.label}
                    </option>
                  ))}
                </select>
                {draft.triggers.length > 1 && (
                  <button
                    className="lb-btn lb-btn-danger"
                    onClick={() =>
                      patch({ triggers: draft.triggers.filter((_, i) => i !== index) })
                    }
                  >
                    移除
                  </button>
                )}
              </div>

              {trigger.type === 'TIME' ? (
                <>
                  <div className="lb-row">
                    <input
                      type="time"
                      className="lb-input"
                      value={minuteToTime(trigger.timeMinute)}
                      onChange={(e) => {
                        const minute = timeToMinute(e.target.value)
                        if (minute != null) patchTrigger(index, { timeMinute: minute })
                      }}
                    />
                    <select
                      className="lb-input lb-grow"
                      value={trigger.repeatType}
                      onChange={(e) =>
                        patchTrigger(index, {
                          repeatType: e.target.value,
                          date: e.target.value === 'ONCE' ? todayText() : trigger.date,
                        })
                      }
                    >
                      {REPEAT_OPTIONS.map((item) => (
                        <option key={item.value} value={item.value}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  {trigger.repeatType === 'ONCE' && (
                    <label className="lb-field">
                      <span>执行日期</span>
                      <input
                        type="date"
                        className="lb-input"
                        value={trigger.date}
                        onChange={(e) => patchTrigger(index, { date: e.target.value })}
                      />
                    </label>
                  )}
                  {trigger.repeatType === 'CUSTOM_WEEKDAYS' && (
                    <div className="lb-row">
                      {WEEKDAY_OPTIONS.map((day) => {
                        const checked = trigger.weekdays.includes(day.value)
                        return (
                          <label key={day.value} className="lb-row">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                patchTrigger(index, {
                                  weekdays: checked
                                    ? trigger.weekdays.filter((value) => value !== day.value)
                                    : [...trigger.weekdays, day.value].sort(),
                                })
                              }
                            />
                            <span>周{day.label}</span>
                          </label>
                        )
                      })}
                    </div>
                  )}
                </>
              ) : (
                <label className="lb-field">
                  <span>关联任务</span>
                  <select
                    className="lb-input"
                    value={trigger.refJobId}
                    onChange={(e) => patchTrigger(index, { refJobId: Number(e.target.value) })}
                  >
                    <option value={0}>请选择任务</option>
                    {jobs.map((job) => (
                      <option key={job.id} value={job.id}>
                        {job.name || `任务 #${job.id}`}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          ))}
        </div>
      </Card>

      <Card>
        <div className="lb-row lb-mb-2">
          <div className="lb-section-heading lb-grow">执行步骤（按顺序串行）</div>
          <button
            className="lb-btn"
            onClick={() =>
              patch({ actions: [...draft.actions, { ...defaultJob(plugins).actions[0] }] })
            }
          >
            ＋ 添加执行项
          </button>
        </div>

        <div className="lb-stack">
          {draft.actions.map((action, index) => {
            const plugin = plugins.find((item) => item.pluginId === action.pluginId)
            return (
              <div key={`action-${index}`} className="lb-stack-2">
                <div className="lb-row">
                  <span className="lb-card-muted">第 {index + 1} 步</span>
                  <select
                    className="lb-input"
                    value={action.type}
                    onChange={(e) => patchAction(index, { type: e.target.value })}
                  >
                    <option value="COLLECT">采集 / 同步</option>
                    <option value="ACTION">调用插件动作</option>
                  </select>
                  <div className="lb-grow" />
                  <button className="lb-btn" onClick={() => moveAction(index, -1)}>
                    上移
                  </button>
                  <button className="lb-btn" onClick={() => moveAction(index, 1)}>
                    下移
                  </button>
                  {draft.actions.length > 1 && (
                    <button
                      className="lb-btn lb-btn-danger"
                      onClick={() => patch({ actions: draft.actions.filter((_, i) => i !== index) })}
                    >
                      移除
                    </button>
                  )}
                </div>

                <div className="lb-row">
                  <select
                    className="lb-input lb-grow"
                    value={action.pluginId}
                    onChange={(e) => changeActionPlugin(index, e.target.value)}
                  >
                    <option value="">请选择插件</option>
                    {plugins.map((item) => (
                      <option key={item.pluginId} value={item.pluginId}>
                        {item.displayName}
                      </option>
                    ))}
                  </select>
                  {plugin && plugin.instances.length > 1 && (
                    <select
                      className="lb-input"
                      value={action.instanceId}
                      onChange={(e) => patchAction(index, { instanceId: e.target.value })}
                    >
                      {plugin.instances.map((instance) => (
                        <option key={instance.instanceId} value={instance.instanceId}>
                          {instance.label || '默认账号'}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                {action.type === 'ACTION' && (
                  <div className="lb-row">
                    {plugin && plugin.actions.length > 0 ? (
                      <select
                        className="lb-input lb-grow"
                        value={action.actionId}
                        onChange={(e) => patchAction(index, { actionId: e.target.value })}
                      >
                        <option value="">请选择动作</option>
                        {plugin.actions.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.name || item.id}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        className="lb-input lb-grow"
                        value={action.actionId}
                        placeholder="动作 ID（插件未声明 actions 时手填）"
                        onChange={(e) => patchAction(index, { actionId: e.target.value })}
                      />
                    )}
                    <input
                      className="lb-input"
                      value={action.value}
                      placeholder="可选参数"
                      onChange={(e) => patchAction(index, { value: e.target.value })}
                    />
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </Card>

      <Card>
        <div className="lb-section-heading lb-mb-2">提醒</div>
        <div className="lb-row">
          <label className="lb-field lb-grow">
            <span>开始执行时</span>
            <select
              className="lb-input"
              value={draft.remindLevel}
              onChange={(e) => patch({ remindLevel: Number(e.target.value) })}
            >
              {REMIND_LEVELS.map((level) => (
                <option key={level.value} value={level.value}>
                  {level.label}
                </option>
              ))}
            </select>
          </label>
          <label className="lb-field lb-grow">
            <span>执行结束时</span>
            <select
              className="lb-input"
              value={draft.finishRemindLevel}
              onChange={(e) => patch({ finishRemindLevel: Number(e.target.value) })}
            >
              {REMIND_LEVELS.map((level) => (
                <option key={level.value} value={level.value}>
                  {level.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </Card>

      {error && <div className="lb-form-error lb-mb-2">{error}</div>}

      <div className="lb-row lb-mt-3">
        <button className="lb-btn lb-btn-primary" disabled={saving} onClick={() => void submit()}>
          {saving ? '保存中…' : '保存'}
        </button>
        <button className="lb-btn" onClick={() => navigate('/tasks')}>
          取消
        </button>
      </div>
    </div>
  )
}
