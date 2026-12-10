import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { WorkflowJobDto, WorkflowRunDto } from '../bridge/types'
import { Card, PageTitle } from '../components/Card'
import { useWorkflow } from '../store/workflows'
import {
  actionSummary,
  formatTimestamp,
  runStatusLabel,
  triggerSummary,
} from './workflowText'

/**
 * 任务编排列表。
 *
 * 一条任务 = 一组触发条件 + 一串按顺序执行的插件动作。
 * 列表只展示摘要，详细的「或/且」与执行顺序放在编辑页，
 * 避免列表上堆满只有配置时才会看的字段。
 */
export function WorkflowsPage() {
  const navigate = useNavigate()
  const data = useWorkflow((s) => s.data)
  const ready = useWorkflow((s) => s.ready)
  const error = useWorkflow((s) => s.error)
  const refresh = useWorkflow((s) => s.refresh)
  const setEnabled = useWorkflow((s) => s.setEnabled)
  const remove = useWorkflow((s) => s.remove)
  const run = useWorkflow((s) => s.run)

  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<WorkflowJobDto | null>(null)

  useEffect(() => {
    // 每次进入都重拉：运行记录与「启用状态」会被定时触发、任务链在别处改写，
    // 只用缓存会让「立即运行」后的记录看不到。
    void refresh()
  }, [refresh])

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

  async function handleRun(job: WorkflowJobDto) {
    if (busy) return
    setBusy(true)
    setActionError(null)
    setNotice(null)
    try {
      const result = await run(job.id)
      if (result.ok) setNotice(`「${job.name}」已执行完成`)
      else setActionError(result.message || '执行失败')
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
    return <div className="lb-card-muted">正在读取任务列表…</div>
  }

  const jobNames: Record<number, string> = {}
  data.jobs.forEach((job) => {
    jobNames[job.id] = job.name
  })
  const enabledCount = data.jobs.filter((job) => job.enabled).length

  return (
    <div>
      <PageTitle>任务</PageTitle>
      <div className="lb-card-muted lb-mb-3">
        共 {data.jobs.length} 个任务，其中 {enabledCount} 个已启用。
        任务可以按时间或其它任务的开始/结束触发，并按顺序执行插件能力。
      </div>

      <div className="lb-row lb-mb-3">
        <button className="lb-btn lb-btn-primary" onClick={() => navigate('/tasks/new')}>
          ＋ 新建任务
        </button>
      </div>

      {actionError && <div className="lb-form-error lb-mb-2">{actionError}</div>}
      {notice && <div className="lb-card-muted lb-mb-2">{notice}</div>}

      {data.jobs.length === 0 ? (
        <Card>
          <div className="lb-section-heading">还没有编排任务</div>
          <div className="lb-card-muted">
            新建一个任务，把「自动记账采集」「ezBookkeeping 同步」之类的插件能力串起来，
            到点自动执行。
          </div>
        </Card>
      ) : (
        <div className="lb-stack">
          {data.jobs.map((job) => (
            <Card key={job.id}>
              <div className="lb-row lb-mb-2">
                <div className="lb-grow">
                  <div className="lb-text-strong">{job.name || '未命名任务'}</div>
                  <div className="lb-card-muted">
                    {job.triggers.length} 个触发 · {job.actions.length} 个执行项 ·{' '}
                    {job.matchMode === 'ALL' ? '全部满足（且）' : '任一满足（或）'}
                  </div>
                </div>
                <button
                  className={job.enabled ? 'lb-switch lb-switch-on' : 'lb-switch'}
                  disabled={busy}
                  aria-label={job.enabled ? '停用这个任务' : '启用这个任务'}
                  onClick={() =>
                    void act(() => setEnabled(job.id, !job.enabled), '切换任务状态失败')
                  }
                >
                  <span />
                </button>
              </div>

              <div className="lb-stack-2 lb-mb-2">
                {job.triggers.map((trigger) => (
                  <div key={trigger.id} className="lb-card-muted">
                    触发：{triggerSummary(trigger, jobNames)}
                  </div>
                ))}
                {job.actions.map((action, index) => (
                  <div key={`${job.id}-a-${index}`} className="lb-card-muted">
                    执行 {index + 1}：{actionSummary(action, data.plugins)}
                  </div>
                ))}
              </div>

              <div className="lb-row">
                <button className="lb-btn" onClick={() => navigate(`/tasks/${job.id}`)}>
                  编辑
                </button>
                <button
                  className="lb-btn"
                  disabled={busy}
                  onClick={() => void handleRun(job)}
                >
                  立即运行
                </button>
                <button
                  className="lb-btn lb-btn-danger"
                  disabled={busy}
                  onClick={() => setPendingDelete(job)}
                >
                  删除
                </button>
              </div>
            </Card>
          ))}
        </div>
      )}

      <div className="lb-mt-4">
        <Card>
          <div className="lb-section-heading lb-mb-2">最近运行</div>
          {data.runs.length === 0 ? (
            <div className="lb-card-muted">还没有运行记录。</div>
          ) : (
            <div className="lb-stack-2">
              {data.runs.map((run) => (
                <RunRow key={run.id} run={run} />
              ))}
            </div>
          )}
        </Card>
      </div>

      {pendingDelete && (
        <div className="lb-modal" onClick={() => setPendingDelete(null)}>
          <div className="lb-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>删除这个任务？</strong>
            </div>
            <div className="lb-card-muted">
              「{pendingDelete.name}」及其运行记录会被一起删除，已执行的插件动作不会回滚。
            </div>
            <div className="lb-modal-actions">
              <button
                className="lb-btn lb-btn-danger"
                disabled={busy}
                onClick={() => {
                  const id = pendingDelete.id
                  setPendingDelete(null)
                  void act(() => remove(id), '删除失败：任务可能已被删除')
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

function RunRow({ run }: { run: WorkflowRunDto }) {
  const failed = run.status === 'FAILED'
  return (
    <div className="lb-row">
      <div className="lb-grow">
        <div className="lb-text-strong">
          {run.jobName || `任务 #${run.jobId}`}
          <span className="lb-card-muted"> · {runStatusLabel(run.status)}</span>
        </div>
        <div className="lb-card-muted">
          {formatTimestamp(run.startedAt)}
          {run.finishedAt ? ` → ${formatTimestamp(run.finishedAt)}` : ''}
        </div>
        {failed && run.message && (
          <div className="lb-card-muted lb-text-error">{run.message}</div>
        )}
      </div>
    </div>
  )
}
