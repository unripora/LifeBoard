import { useEffect } from 'react'
import { useRemind } from '../../store/remind'

type Level = 'NONE' | 'WEAK' | 'STRONG'

const LEVELS: Array<{ value: Level; label: string }> = [
  { value: 'NONE', label: '建不提醒' },
  { value: 'WEAK', label: '建弱提醒' },
  { value: 'STRONG', label: '建强提醒' },
]

/**
 * 提醒自检面板（原「提醒」页签）。
 *
 * 结构对照 `RemindTestScreen`：权限状态 → 三档测试 → 任务列表 → 执行日志。
 * 桌面端没有系统权限模型时权限组为空，页面如实显示「无权限项」，
 * 不画一只点了没反应的「去开启」按钮。
 */
export function RemindPanel() {
  const data = useRemind((s) => s.data)
  const ready = useRemind((s) => s.ready)
  const error = useRemind((s) => s.error)
  const busy = useRemind((s) => s.busy)
  const log = useRemind((s) => s.log)
  const load = useRemind((s) => s.load)
  const refresh = useRemind((s) => s.refresh)
  const create = useRemind((s) => s.create)
  const trigger = useRemind((s) => s.trigger)
  const clear = useRemind((s) => s.clear)

  useEffect(() => {
    void load()
  }, [load])

  if (error) return <div className="lb-form-error">加载失败：{error}</div>
  if (!ready || !data) return <div className="lb-card-muted">正在读取提醒状态…</div>

  const missing = data.permissions.filter((item) => !item.granted)

  return (
    <>
      <section className="lb-fold-section">
        <div className="lb-section-heading">
          {missing.length === 0 ? '提醒权限已就绪' : '提醒权限待开启'}
        </div>
        {data.permissions.length === 0 ? (
          <div className="lb-card-muted">当前平台没有需要检查的提醒权限项</div>
        ) : (
          <div className="lb-stack-2">
            {data.permissions.map((item) => (
              <div key={item.key} className="lb-windowrow">
                <div>
                  <div>
                    {item.granted ? '✓' : '✗'} {item.title}
                  </div>
                  <div className="lb-card-muted">{item.description}</div>
                </div>
                <span className="lb-card-muted">{item.granted ? '已授权' : '未授权'}</span>
              </div>
            ))}
          </div>
        )}
        <div className="lb-mt-3">
          <button className="lb-btn lb-btn-ghost" onClick={() => void refresh()}>
            重新检测
          </button>
        </div>
      </section>

      <section className="lb-fold-section">
        <div className="lb-section-heading">三档提醒测试</div>
        <div className="lb-card-muted lb-my-2">
          测试任务的阈值设为 999，永远不达成，因此随时可以触发提醒。
        </div>
        <div className="lb-row-wrap">
          {LEVELS.map((level) => (
            <button
              key={level.value}
              className="lb-btn"
              disabled={busy}
              onClick={() => void create(level.value)}
            >
              {level.label}
            </button>
          ))}
          <button className="lb-btn lb-btn-ghost" disabled={busy} onClick={() => void clear()}>
            清理测试任务
          </button>
        </div>
      </section>

      <section className="lb-fold-section">
        <div className="lb-section-heading">任务列表</div>
        {data.tasks.length === 0 ? (
          <div className="lb-card-muted">暂无启用任务，先创建一个测试任务</div>
        ) : (
          <div className="lb-stack-2">
            {data.tasks.map((task) => (
              <div key={task.id} className="lb-windowrow">
                <div>
                  <div>{task.title}</div>
                  <div className="lb-card-muted">
                    #{task.id} · {task.level} · 阈值 {Math.floor(task.threshold)}
                  </div>
                </div>
                <button
                  className="lb-btn lb-btn-ghost"
                  disabled={busy}
                  onClick={() => void trigger(task.id)}
                >
                  立即触发
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="lb-fold-section">
        <div className="lb-section-heading">执行日志</div>
        {log.length === 0 ? (
          <div className="lb-card-muted">尚无操作</div>
        ) : (
          <div className="lb-stack-xs">
            {log.map((line, index) => (
              <div key={`${line}-${index}`} className="lb-card-muted">
                {line}
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  )
}
