import { useEffect, useState, type ReactNode } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import type { RuleEditDto, RuleSaveRequestDto, WindowDto } from '../bridge/types'
import { bridge } from '../bridge'
import { Card, PageTitle } from '../components/Card'
import { useRules } from '../store/rules'

const REPEAT_OPTIONS = [
  { value: 'DAILY', label: '每日' },
  { value: 'WEEKLY', label: '每周' },
  { value: 'MONTHLY', label: '每月' },
  { value: 'YEARLY', label: '每年' },
  { value: 'WORKDAY', label: '法定工作日' },
  { value: 'CUSTOM_WEEKDAYS', label: '自定义星期' },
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

const BUCKET_OPTIONS = [
  { value: 'FLAG', label: '每天只算一次' },
  { value: 'COUNT', label: '命中几次算几次' },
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
 * 规则编辑页（S3）。
 *
 * 字段逐项对照 `RuleEditScreen`：选应用 → 选数据源 → 匹配条件 → 生效时间 → 计数方式。
 * 保存校验由 Kotlin 侧给出文案（`rules.save`），这里只在提交后展示返回的错误，
 * 不重复维护一份校验规则。
 */
export function RuleEditPage() {
  const { ruleId: rawId } = useParams<{ ruleId: string }>()
  const ruleId = rawId && rawId !== 'new' && Number.isFinite(Number(rawId)) ? Number(rawId) : 0
  const [searchParams] = useSearchParams()
  const presetPackage = searchParams.get('package') ?? ''
  const navigate = useNavigate()

  const edit = useRules((s) => s.edit)
  const save = useRules((s) => s.save)
  const remove = useRules((s) => s.remove)

  const [draft, setDraft] = useState<RuleEditDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const [manualKey, setManualKey] = useState('')
  const [newSourceName, setNewSourceName] = useState('')
  const [newSourceBucket, setNewSourceBucket] = useState('COUNT')
  const [creatingSource, setCreatingSource] = useState(false)

  async function reload(targetId: number, packageName: string) {
    setLoading(true)
    setError(null)
    try {
      const result = await edit(targetId, packageName)
      setDraft(result)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    setDraft(null)
    void reload(ruleId, presetPackage)
    // presetPackage 只在首次进入时作为新增规则的预填值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ruleId])

  function patch(change: Partial<RuleEditDto>) {
    setDraft((current) => (current ? { ...current, ...change } : current))
  }

  function setWindow(index: number, change: Partial<WindowDto>) {
    if (!draft) return
    patch({
      windows: draft.windows.map((window, i) =>
        i === index ? { ...window, ...change } : window,
      ),
    })
  }

  function addWindow() {
    if (!draft) return
    patch({ windows: [...draft.windows, { startMinute: 0, endMinute: 23 * 60 + 59 }] })
  }

  function removeWindow(index: number) {
    if (!draft || draft.windows.length <= 1) return
    patch({ windows: draft.windows.filter((_, i) => i !== index) })
  }

  function toggleWeekday(day: number) {
    if (!draft) return
    const next = draft.weekdays.includes(day)
      ? draft.weekdays.filter((item) => item !== day)
      : [...draft.weekdays, day].sort((a, b) => a - b)
    patch({ weekdays: next })
  }

  async function handleSave() {
    if (!draft || saving) return
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const request: RuleSaveRequestDto = {
        id: draft.id,
        packageName: draft.packageName,
        sourceKey: draft.sourceKey,
        bucket: draft.bucket,
        includeKeywords: draft.includeKeywords,
        excludeKeywords: draft.excludeKeywords,
        timeRegex: draft.timeRegex,
        windows: draft.windows,
        startDate: draft.startDate,
        endDate: draft.endDate,
        repeatType: draft.repeatType,
        weekdays: draft.weekdays,
        anchorDay: draft.anchorDay,
        anchorMonth: draft.anchorMonth,
        dailyOnce: draft.dailyOnce,
        enabled: draft.enabled,
      }
      const result = await save(request)
      if (!result.ok) {
        setError(result.message ?? '保存失败')
        return
      }
      navigate('/rules')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!draft || draft.id === 0 || saving) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setSaving(true)
    setError(null)
    try {
      const ok = await remove(draft.id)
      if (ok) navigate('/rules')
      else setError('删除失败：规则可能已被删除')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  async function handleCreateSource() {
    if (creatingSource) return
    setCreatingSource(true)
    setError(null)
    setNotice(null)
    try {
      const result = await bridge.call('rules.source.create', {
        name: newSourceName,
        bucket: newSourceBucket,
      })
      if (!result.ok) {
        setError(result.message ?? '新建数据源失败')
        return
      }
      setNotice(result.message)
      setNewSourceName('')
      // 重新拉一次编辑页：新数据源出现在候选里，且带上真正的 key
      if (draft) await reload(draft.id, draft.packageName)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setCreatingSource(false)
    }
  }

  if (!draft) {
    return (
      <div>
        <PageTitle>{ruleId === 0 ? '新增规则' : '编辑规则'}</PageTitle>
        <div className="lb-card-muted">{loading ? '正在读取规则…' : error ?? '规则不存在'}</div>
      </div>
    )
  }

  const showWeekdays =
    draft.repeatType === 'WEEKLY' || draft.repeatType === 'CUSTOM_WEEKDAYS'
  const showMonth = draft.repeatType === 'MONTHLY' || draft.repeatType === 'YEARLY'
  const showYear = draft.repeatType === 'YEARLY'

  return (
    <div>
      <PageTitle>{draft.id === 0 ? '新增规则' : '编辑规则'}</PageTitle>

      <Card>
        <div className="lb-taskform">
          {draft.warning && <div className="lb-form-error">{draft.warning}</div>}

          <Field label="1. 选择应用">
            <select
              className="lb-input"
              value={draft.packageName}
              onChange={(e) => {
                const key = e.target.value
                const app = draft.apps.find((item) => item.key === key)
                patch({ packageName: key, appLabel: app?.label ?? '' })
              }}
            >
              <option value="">（未选择）</option>
              {draft.packageName !== '' &&
                !draft.apps.some((app) => app.key === draft.packageName) && (
                  <option value={draft.packageName}>
                    {draft.appLabel || '未识别的应用'} · {draft.packageName}
                  </option>
                )}
              {draft.apps.map((app) => (
                <option key={app.key} value={app.key}>
                  {app.label}
                </option>
              ))}
            </select>
            <div className="lb-card-muted">
              找不到时可直接填写标识符：手机填包名，电脑填程序路径。
            </div>
            <div className="lb-windowrow">
              <input
                className="lb-input"
                value={manualKey}
                placeholder="手动填写标识符"
                onChange={(e) => setManualKey(e.target.value)}
              />
              <button
                className="lb-btn"
                disabled={!manualKey.trim()}
                onClick={() => patch({ packageName: manualKey.trim(), appLabel: '' })}
              >
                使用这个标识符
              </button>
            </div>
          </Field>

          <Field label="2. 命中后记到哪个数据源">
            <select
              className="lb-input"
              value={draft.sourceKey}
              onChange={(e) => {
                const key = e.target.value
                const source = draft.sources.find((item) => item.key === key)
                patch({
                  sourceKey: key,
                  bucket: source?.bucket ?? draft.bucket,
                })
              }}
            >
              <option value="">（未选择）</option>
              {draft.sourceKey !== '' &&
                !draft.sources.some((source) => source.key === draft.sourceKey) && (
                  <option value={draft.sourceKey}>{draft.sourceKey}（已不可用）</option>
                )}
              {draft.sources.map((source) => (
                <option key={source.key} value={source.key}>
                  {source.displayName}
                  {source.isCustom ? ' · 自建' : ''}
                </option>
              ))}
            </select>
            <div className="lb-windowrow">
              <input
                className="lb-input"
                value={newSourceName}
                placeholder="新建数据源名称"
                onChange={(e) => setNewSourceName(e.target.value)}
              />
              <select
                className="lb-input"
                value={newSourceBucket}
                onChange={(e) => setNewSourceBucket(e.target.value)}
              >
                <option value="COUNT">计数</option>
                <option value="DURATION_MINUTES">分钟</option>
              </select>
              <button
                className="lb-btn"
                disabled={creatingSource || !newSourceName.trim()}
                onClick={() => void handleCreateSource()}
              >
                ＋ 新建
              </button>
            </div>
          </Field>

          <Field label="3. 计数方式">
            <select
              className="lb-input"
              value={draft.bucket}
              onChange={(e) => patch({ bucket: e.target.value })}
            >
              {BUCKET_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </Field>

          <Field label="包含关键词（逗号分隔，留空表示任何内容都算）">
            <input
              className="lb-input"
              value={draft.includeKeywords}
              onChange={(e) => patch({ includeKeywords: e.target.value })}
            />
          </Field>

          <Field label="排除关键词（逗号分隔）">
            <input
              className="lb-input"
              value={draft.excludeKeywords}
              onChange={(e) => patch({ excludeKeywords: e.target.value })}
            />
          </Field>

          <Field label="时间正则（可选，从内容里提取数字）">
            <input
              className="lb-input"
              value={draft.timeRegex}
              placeholder="例如 (\\d+) 分钟"
              onChange={(e) => patch({ timeRegex: e.target.value })}
            />
          </Field>

          <Field label="检测时段">
            <div className="lb-windowlist">
              {draft.windows.map((window, index) => (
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
                    disabled={draft.windows.length <= 1}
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
                value={draft.startDate}
                onChange={(e) => patch({ startDate: e.target.value })}
              />
            </Field>
            <Field label="生效结束日期">
              <input
                className="lb-input"
                type="date"
                value={draft.endDate}
                onChange={(e) => patch({ endDate: e.target.value })}
              />
            </Field>
          </div>

          <Field label="重复周期">
            <select
              className="lb-input"
              value={draft.repeatType}
              onChange={(e) => patch({ repeatType: e.target.value })}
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
                      checked={draft.weekdays.includes(day.value)}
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
              {showYear && (
                <Field label="生效月份">
                  <input
                    className="lb-input"
                    type="number"
                    min={1}
                    max={12}
                    value={draft.anchorMonth}
                    onChange={(e) => patch({ anchorMonth: Number(e.target.value) })}
                  />
                </Field>
              )}
              <Field label="生效日">
                <input
                  className="lb-input"
                  type="number"
                  min={1}
                  max={31}
                  value={draft.anchorDay}
                  onChange={(e) => patch({ anchorDay: Number(e.target.value) })}
                />
              </Field>
            </div>
          )}

          <label className="lb-taskform-check">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => patch({ enabled: e.target.checked })}
            />
            启用这条规则
          </label>

          {notice && <div className="lb-card-muted">{notice}</div>}
          {error && <div className="lb-form-error">{error}</div>}

          <div className="lb-taskform-actions">
            <button
              className="lb-btn lb-btn-primary"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? '保存中…' : '保存'}
            </button>
            <button className="lb-btn" onClick={() => navigate('/rules')}>
              取消
            </button>
            {draft.id !== 0 && (
              <button
                className="lb-btn lb-btn-danger"
                disabled={saving}
                onClick={() => void handleDelete()}
              >
                {confirmDelete ? '确认删除' : '删除规则'}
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
