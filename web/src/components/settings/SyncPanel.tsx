import { useCallback, useEffect, useState } from 'react'
import { bridge } from '../../bridge'
import type {
  SyncBackupDto,
  SyncChannel,
  SyncConfigPatch,
  SyncStatusDto,
} from '../../bridge/types'
import { Card } from '../Card'
import { SubPage } from './SubPage'

/**
 * 设置子页「多设备同步」。
 *
 * 支持两条通道：WebDAV（坚果云/群晖/Nextcloud）与 Cloudflare Worker + R2。
 * 密码/令牌不回显：保存时留空表示「不修改」，单独提供清除按钮。
 */
export function SyncPanel({ onBack }: { onBack: () => void }) {
  const [status, setStatus] = useState<SyncStatusDto | null>(null)
  const [channel, setChannel] = useState<SyncChannel>('webdav')
  const [url, setUrl] = useState('')
  const [user, setUser] = useState('')
  const [password, setPassword] = useState('')
  const [cfEndpoint, setCfEndpoint] = useState('')
  const [cfSpace, setCfSpace] = useState('')
  const [cfToken, setCfToken] = useState('')
  const [auto, setAuto] = useState(false)
  const [interval, setIntervalHours] = useState('6')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [backups, setBackups] = useState<SyncBackupDto[] | null>(null)

  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

  const applyStatus = (next: SyncStatusDto) => {
    setStatus(next)
    setChannel(next.channel === 'cloudflare' ? 'cloudflare' : 'webdav')
    setUrl(next.url)
    setUser(next.user)
    setCfEndpoint(next.cfEndpoint)
    setCfSpace(next.cfSpace)
    setAuto(next.auto)
    setIntervalHours(String(next.intervalHours))
  }

  const refresh = useCallback(async () => {
    try {
      applyStatus(await bridge.call('sync.config.get', undefined))
    } catch (error) {
      setMessage(errorText(error))
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const save = async () => {
    setBusy(true)
    try {
      const patch: SyncConfigPatch = {
        channel,
        url: url.trim(),
        user: user.trim(),
        cfEndpoint: cfEndpoint.trim(),
        cfSpace: cfSpace.trim(),
        auto,
        intervalHours: Number.parseInt(interval, 10) || 6,
      }
      if (password) patch.password = password
      if (cfToken) patch.cfToken = cfToken
      applyStatus(await bridge.call('sync.config.set', patch))
      setPassword('')
      setCfToken('')
      setMessage('已保存')
    } catch (error) {
      setMessage(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const clearPassword = async () => {
    setBusy(true)
    try {
      applyStatus(await bridge.call('sync.config.set', { password: '' }))
      setMessage('已清除密码')
    } catch (error) {
      setMessage(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const clearToken = async () => {
    setBusy(true)
    try {
      applyStatus(await bridge.call('sync.config.set', { cfToken: '' }))
      setMessage('已清除令牌')
    } catch (error) {
      setMessage(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const testConnection = async () => {
    setBusy(true)
    try {
      const patch: SyncConfigPatch = {
        channel,
        url: url.trim(),
        user: user.trim(),
        cfEndpoint: cfEndpoint.trim(),
        cfSpace: cfSpace.trim(),
      }
      if (password) patch.password = password
      if (cfToken) patch.cfToken = cfToken
      const result = await bridge.call('sync.test', patch)
      setMessage(result.message || '连接成功')
    } catch (error) {
      setMessage(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const runNow = async () => {
    setBusy(true)
    try {
      const result = await bridge.call('sync.run', undefined)
      const stat = result as {
        rows?: number
        conflicts?: number
        devices?: number
        conflictItems?: string[]
      }
      const items = stat.conflictItems ?? []
      const detail = items.length ? `；冲突：${items.slice(0, 5).join('、')}` : ''
      setMessage(
        `同步完成：${stat.rows ?? 0} 行，${stat.devices ?? 0} 台设备，冲突 ${stat.conflicts ?? 0}${detail}`,
      )
      await refresh()
    } catch (error) {
      setMessage(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const loadBackups = async () => {
    try {
      const result = await bridge.call('sync.backups.list', undefined)
      setBackups(result.backups)
    } catch {
      // 未配置通道时静默：列表为空即可，真正操作时再给出明确错误
      setBackups([])
    }
  }

  const cloudBackup = async () => {
    setBusy(true)
    try {
      const result = await bridge.call('sync.backup', undefined)
      setBackups(result.backups)
      setMessage(`已备份到云端，当前共 ${result.backups.length} 份`)
    } catch (error) {
      setMessage(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const cloudRestore = async (item: SyncBackupDto) => {
    const label = new Date(Number(item.createdAt)).toLocaleString()
    if (!window.confirm(`恢复会用 ${label} 的备份覆盖当前本地数据（恢复前会自动再备份一次），继续？`)) {
      return
    }
    setBusy(true)
    try {
      const result = await bridge.call('sync.restore', { id: item.id })
      setMessage(`已从云端备份恢复：${result.rows ?? 0} 行`)
      await loadBackups()
      await refresh()
    } catch (error) {
      setMessage(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const localBackup = async () => {
    setBusy(true)
    try {
      const result = await bridge.call('sync.backup.local', undefined)
      if (result.cancelled) {
        setMessage('已取消本地备份')
      } else {
        setMessage(`已保存本地备份：${result.path ?? ''}`)
      }
    } catch (error) {
      setMessage(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const localRestore = async () => {
    if (!window.confirm('本地恢复会用所选文件覆盖当前本地数据（恢复前会保留一份安全备份），继续？')) {
      return
    }
    setBusy(true)
    try {
      const result = await bridge.call('sync.restore.local', undefined)
      if (result.cancelled) {
        setMessage('已取消本地恢复')
      } else {
        setMessage(`已从本地备份恢复：${result.rows ?? 0} 行`)
        await refresh()
      }
    } catch (error) {
      setMessage(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (status && (status.hasPassword || status.hasToken)) {
      void loadBackups()
    }
    // 只在凭据状态变化时重拉列表，避免每次渲染都请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.hasPassword, status?.hasToken])

  if (!status) {
    return (
      <SubPage title="多设备同步" onBack={onBack}>
        <p className="lb-hint">正在读取同步配置…</p>
      </SubPage>
    )
  }

  const hasCredential = channel === 'cloudflare' ? status.hasToken : status.hasPassword

  return (
    <SubPage title="多设备同步" onBack={onBack}>
      <Card>
        <div className="lb-settings-title">同步通道</div>
        <label className="lb-field">
          <span>通道</span>
          <select
            className="lb-input"
            value={channel}
            onChange={(event) => setChannel(event.target.value as SyncChannel)}
            disabled={busy}
          >
            <option value="webdav">WebDAV（坚果云 / 群晖 / Nextcloud）</option>
            <option value="cloudflare">Cloudflare Worker + R2</option>
          </select>
        </label>
        <p className="lb-hint">
          两条通道的数据格式与合并规则完全一致，只需选择一种；切换后记得保存并测试连接。
        </p>
      </Card>

      {channel === 'webdav' ? (
        <Card>
          <div className="lb-settings-title">WebDAV</div>
          <p className="lb-hint">
            填 WebDAV 账号根地址（如坚果云 https://dav.jianguoyun.com/dav/），
            应用会自动使用其下的 lifeboard 子目录；密码用系统加密保存，不会写进同步快照。
          </p>
          <label className="lb-field">
            <span>地址</span>
            <input
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://dav.jianguoyun.com/dav/"
            />
          </label>
          <label className="lb-field">
            <span>账号</span>
            <input value={user} onChange={(event) => setUser(event.target.value)} />
          </label>
          <label className="lb-field">
            <span>密码 / 应用专用密码</span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={status.hasPassword ? '已保存，留空表示不修改' : '未设置'}
            />
          </label>
          <div className="lb-proxy-actions">
            <button className="lb-btn" disabled={busy} onClick={() => void save()}>
              保存
            </button>
            <button
              className="lb-btn lb-btn-ghost"
              disabled={busy}
              onClick={() => void testConnection()}
            >
              测试连接
            </button>
            {status.hasPassword && (
              <button
                className="lb-btn lb-btn-ghost"
                disabled={busy}
                onClick={() => void clearPassword()}
              >
                清除密码
              </button>
            )}
          </div>
        </Card>
      ) : (
        <Card>
          <div className="lb-settings-title">Cloudflare Worker</div>
          <p className="lb-hint">
            部署 tools/cloudflare-sync-worker 后填写 Worker 地址、空间名与令牌。多台设备填同一个空间名。
          </p>
          <label className="lb-field">
            <span>Worker 地址</span>
            <input
              value={cfEndpoint}
              onChange={(event) => setCfEndpoint(event.target.value)}
              placeholder="https://lifeboard-sync.xxx.workers.dev"
            />
          </label>
          <label className="lb-field">
            <span>空间名</span>
            <input
              value={cfSpace}
              onChange={(event) => setCfSpace(event.target.value)}
              placeholder="my-lifeboard"
            />
          </label>
          <label className="lb-field">
            <span>同步令牌</span>
            <input
              type="password"
              value={cfToken}
              onChange={(event) => setCfToken(event.target.value)}
              placeholder={status.hasToken ? '已保存，留空表示不修改' : '未设置'}
            />
          </label>
          <div className="lb-proxy-actions">
            <button className="lb-btn" disabled={busy} onClick={() => void save()}>
              保存
            </button>
            <button
              className="lb-btn lb-btn-ghost"
              disabled={busy}
              onClick={() => void testConnection()}
            >
              测试连接
            </button>
            {status.hasToken && (
              <button
                className="lb-btn lb-btn-ghost"
                disabled={busy}
                onClick={() => void clearToken()}
              >
                清除令牌
              </button>
            )}
          </div>
        </Card>
      )}

      <Card>
        <div className="lb-settings-title">自动同步</div>
        <div className="lb-settings-switchrow">
          <span>改动后自动同步，启动与回到前台时按间隔检查</span>
          <button
            className={'lb-switch' + (auto ? ' lb-switch-on' : '')}
            onClick={() => setAuto((value) => !value)}
            aria-label="启用自动同步"
            disabled={busy}
          >
            <span />
          </button>
        </div>
        <label className="lb-field lb-mt-3">
          <span>检查间隔（小时）</span>
          <input
            type="number"
            min={1}
            max={168}
            value={interval}
            onChange={(event) => setIntervalHours(event.target.value)}
          />
        </label>
        <p className="lb-hint">连续改动只会在停止 30 秒后上传一次；插件采集数据不会触发即时上传。</p>
      </Card>

      <Card>
        <div className="lb-settings-title">备份与恢复</div>
        <p className="lb-hint">
          云端备份保存到当前同步通道（最多保留 10 份，新备份在前）；本地备份会弹系统对话框选择保存位置。
          恢复为整体覆盖，恢复前会自动保留一份当前状态。
        </p>
        <div className="lb-proxy-actions">
          <button
            className="lb-btn"
            disabled={busy || !hasCredential}
            onClick={() => void cloudBackup()}
          >
            备份到云端
          </button>
          <button
            className="lb-btn lb-btn-ghost"
            disabled={busy || !hasCredential}
            onClick={() => void loadBackups()}
          >
            刷新备份列表
          </button>
        </div>
        <div className="lb-proxy-actions lb-mt-3">
          <button className="lb-btn" disabled={busy} onClick={() => void localBackup()}>
            备份到本地
          </button>
          <button className="lb-btn lb-btn-ghost" disabled={busy} onClick={() => void localRestore()}>
            从本地恢复
          </button>
        </div>
        {backups && backups.length > 0 && (
          <div className="lb-kv lb-mt-3">
            {backups.map((item) => (
              <div key={item.id}>
                <span>
                  {new Date(Number(item.createdAt)).toLocaleString()}
                  <span className="lb-hint">
                    {'  '}
                    {item.source === 'auto' ? '自动' : '手动'} · {Math.max(1, Math.round(item.size / 1024))} KB
                  </span>
                </span>
                <button
                  className="lb-btn lb-btn-ghost lb-btn-mini"
                  disabled={busy}
                  onClick={() => void cloudRestore(item)}
                >
                  恢复
                </button>
              </div>
            ))}
          </div>
        )}
        {backups && backups.length === 0 && (
          <p className="lb-hint lb-mt-3">云端还没有备份</p>
        )}
      </Card>

      <Card>
        <div className="lb-settings-title">状态</div>
        <div className="lb-kv">
          <div>
            <span>本机设备 ID</span>
            <span className="lb-mono">{status.deviceId || '—'}</span>
          </div>
          <div>
            <span>上次同步</span>
            <span>{status.lastAt ? new Date(Number(status.lastAt)).toLocaleString() : '还没同步过'}</span>
          </div>
          <div>
            <span>结果</span>
            <span>{status.lastResult || '—'}</span>
          </div>
        </div>
        <div className="lb-proxy-actions">
          <button
            className="lb-btn lb-btn-primary"
            disabled={busy || !hasCredential}
            onClick={() => void runNow()}
          >
            立即同步
          </button>
        </div>
      </Card>

      {message && (
        <div className="lb-toast">
          <span>{message}</span>
          <button className="lb-btn lb-btn-ghost lb-btn-mini" onClick={() => setMessage(null)}>
            知道了
          </button>
        </div>
      )}
    </SubPage>
  )
}
