import { useEffect, useState } from 'react'
import { Card, PageTitle } from '../components/Card'
import { bridge } from '../bridge'
import type { IpcDebugDto } from '../bridge/types'

/**
 * IPC 双通道自检页（1.2）。
 *
 * 对照 Android 原 `IpcDebugScreen`：主通道 ContentProvider 写入读回、
 * 兜底通道 JSONL 入队回灌。桌面/Docker 没有这条链路，`available=false` 时
 * 只说明当前平台没有，不画按钮。
 */
export function DebugPage() {
  const [data, setData] = useState<IpcDebugDto | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function run(action: string) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      setData(await bridge.call('app.ipc.debug', { action }))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void run('status')
    // 首屏只读一次状态；后续动作由按钮触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div>
      <PageTitle>自检</PageTitle>
      <div className="lb-card-muted" style={{ marginBottom: 12 }}>
        面板数据不对时先跑一遍：主通道验证 ContentProvider 写入，兜底通道验证 JSONL 队列回灌。
      </div>

      {error && <div className="lb-form-error" style={{ marginBottom: 12 }}>{error}</div>}

      {!data ? (
        <div className="lb-card-muted">正在读取自检状态…</div>
      ) : !data.available ? (
        <Card>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>当前平台没有 IPC 自检</div>
          <div className="lb-card-muted">
            IPC 双通道（ContentProvider + JSONL 兜底）只在 Android 上存在。
            桌面与容器形态走的是同进程核心或 HTTP/WS，没有这条链路。
          </div>
        </Card>
      ) : (
        <>
          <Card>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>主通道 · ContentProvider</div>
            <div className="lb-card-muted" style={{ marginBottom: 8 }}>
              写入一条当日屏幕使用时长，再读回验证 Provider 通路。
            </div>
            <button className="lb-btn lb-btn-primary" disabled={busy} onClick={() => void run('write')}>
              写入并读取
            </button>
          </Card>

          <Card>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>兜底通道 · JSONL</div>
            <div className="lb-card-muted" style={{ marginBottom: 8 }}>
              模拟 Provider 不可用：先写入兜底队列，再回灌。
            </div>
            <button className="lb-btn" disabled={busy} onClick={() => void run('queue')}>
              入队并回灌
            </button>
          </Card>

          <Card>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
              <div style={{ flex: 1, fontWeight: 600 }}>状态</div>
              <button className="lb-btn" disabled={busy} onClick={() => void run('status')}>
                刷新状态
              </button>
            </div>
            {data.lines.length === 0 ? (
              <div className="lb-card-muted">（无输出）</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {data.lines.map((line, index) => (
                  <div key={index} style={{ fontSize: 12 }}>
                    {line}
                  </div>
                ))}
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  )
}
