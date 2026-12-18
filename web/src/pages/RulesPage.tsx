import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { RuleRowDto } from '../bridge/types'
import { Card, PageTitle } from '../components/Card'
import { useRules } from '../store/rules'
import { MetricsCards } from './rules/MetricsCards'

/** 计数显示：整数不带小数点，与 Kotlin 的 `formatRuleCount` 一致 */
function formatCount(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

/**
 * 规则列表页（S3）。
 *
 * 结构对照 `RulesScreen`：顶部授权提示 → 操作按钮 → 按应用分组。
 * 分组是必须的——一条规则天然是「某个应用 + 某个内容条件」，
 * 平铺后用户看不出「这个应用我到底配了几条」。
 */
export function RulesPage() {
  const navigate = useNavigate()
  const data = useRules((s) => s.data)
  const ready = useRules((s) => s.ready)
  const error = useRules((s) => s.error)
  const load = useRules((s) => s.load)
  const toggle = useRules((s) => s.toggle)
  const remove = useRules((s) => s.remove)
  const clearToday = useRules((s) => s.clearToday)
  const refreshPermissions = useRules((s) => s.refreshPermissions)

  const [pendingDelete, setPendingDelete] = useState<RuleRowDto | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    void load()
  }, [load])

  async function act(action: () => Promise<boolean>, failMessage: string) {
    if (busy) return
    setBusy(true)
    setActionError(null)
    setNotice(null)
    try {
      const ok = await action()
      if (!ok) setActionError(failMessage)
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function handleClearToday() {
    if (busy) return
    setBusy(true)
    setActionError(null)
    setNotice(null)
    try {
      const ok = await clearToday()
      if (ok) setNotice('已清空今日计数')
      else setActionError('清空今日计数失败')
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  if (error) {
    return <div className="lb-form-error">加载失败：{error}</div>
  }
  if (!ready || !data) {
    return <div className="lb-card-muted">正在读取规则…</div>
  }

  const channelReady = data.listenerEnabled || data.captureEnabled

  return (
    <div>
      <PageTitle>规则</PageTitle>
      <div className="lb-card-muted lb-mb-3">
        共 {data.ruleCount} 条，其中 {data.enabledCount} 条已启用
      </div>

      {!channelReady && (
        <div className="lb-mb-3">
          <Card>
            <div className="lb-section-heading lb-text-error">
              采集通道未开启
            </div>
            <div className="lb-card-muted">
              规则需要采集通道才能拿到内容。通道没开时，下面所有规则都不会产生数据。
            </div>
            <div className="lb-mt-3">
              <button
                className="lb-btn"
                disabled={busy}
                onClick={() => void refreshPermissions()}
              >
                重新检查
              </button>
            </div>
          </Card>
        </div>
      )}

      <div className="lb-row lb-mb-3">
        <button className="lb-btn lb-btn-primary" onClick={() => navigate('/rules/new')}>
          ＋ 新增规则
        </button>
        <button className="lb-btn" disabled={busy} onClick={() => void handleClearToday()}>
          清空今日计数
        </button>
      </div>

      {actionError && (
        <div className="lb-form-error lb-mb-2">
          {actionError}
        </div>
      )}
      {notice && (
        <div className="lb-card-muted lb-mb-2">
          {notice}
        </div>
      )}

      {data.groups.length === 0 ? (
        <Card>
          <div className="lb-section-heading">还没有任何规则</div>
          <div className="lb-card-muted">
            规则用来把「某个应用里出现的内容」变成计数。先新增一条试试。
          </div>
        </Card>
      ) : (
        <div className="lb-stack">
          {data.groups.map((group) => (
            <Card key={group.packageName}>
              <div className="lb-row lb-mb-2">
                <div className="lb-grow">
                  <div className="lb-text-strong">
                    {group.appLabel || group.packageName}
                  </div>
                  <div className="lb-card-muted">
                    {group.appLabel ? group.packageName : '未识别的应用标识'}
                  </div>
                </div>
                <span className="lb-card-muted">今日合计 {formatCount(group.todayTotal)}</span>
                <span className="lb-pill">{group.rules.length} 条</span>
              </div>

              <div className="lb-stack-2">
                {group.rules.map((rule) => (
                  <div key={rule.id} className="lb-rule-row">
                    <div className="lb-grow">
                      <div className="lb-rule-title">
                        {rule.sourceName || '（数据源缺失）'}
                      </div>
                      <div className="lb-card-muted">{rule.conditionSummary}</div>
                      <div className="lb-card-muted">
                        今日 {rule.todayCount == null ? '—' : formatCount(rule.todayCount)} ·{' '}
                        {rule.scheduleSummary}
                      </div>
                    </div>
                    <button className="lb-btn" onClick={() => navigate(`/rules/${rule.id}`)}>
                      编辑
                    </button>
                    <button
                      className={rule.enabled ? 'lb-switch lb-switch-on' : 'lb-switch'}
                      disabled={busy}
                      aria-label={rule.enabled ? '停用这条规则' : '启用这条规则'}
                      onClick={() =>
                        void act(
                          () => toggle(rule.id, !rule.enabled),
                          '切换规则状态失败：规则可能已被删除',
                        )
                      }
                    >
                      <span />
                    </button>
                    <button
                      className="lb-btn lb-btn-danger"
                      disabled={busy}
                      onClick={() => setPendingDelete(rule)}
                    >
                      删除
                    </button>
                  </div>
                ))}
              </div>

              <div className="lb-mt-3">
                <button
                  className="lb-btn"
                  onClick={() =>
                    navigate(`/rules/new?package=${encodeURIComponent(group.packageName)}`)
                  }
                >
                  ＋ 为此应用新增规则
                </button>
              </div>
            </Card>
          ))}
        </div>
      )}

      {/* 数据指标（原「指标」页签）：并入规则页，分组卡片默认收拢 */}
      <div className="lb-mt-4">
        <div className="lb-section-heading lb-mb-2">数据指标</div>
        <MetricsCards />
      </div>

      {pendingDelete && (
        <div className="lb-modal" onClick={() => setPendingDelete(null)}>
          <div className="lb-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>删除这条规则？</strong>
            </div>
            <div className="lb-card-muted">
              删除后「{pendingDelete.sourceName}」不再计数，已记录的历史数据不受影响。
            </div>
            <div className="lb-modal-actions">
              <button
                className="lb-btn lb-btn-danger"
                disabled={busy}
                onClick={() => {
                  const id = pendingDelete.id
                  setPendingDelete(null)
                  void act(() => remove(id), '删除失败：规则可能已被删除')
                }}
              >
                删除
              </button>
              <button className="lb-btn" onClick={() => setPendingDelete(null)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
