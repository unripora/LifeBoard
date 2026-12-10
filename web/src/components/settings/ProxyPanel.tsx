import { useCallback, useEffect, useState } from 'react'
import { bridge } from '../../bridge'
import type { PluginProxyAuditEntryDto, PluginProxyStatusDto } from '../../bridge/types'
import { Card } from '../Card'
import { HintTip } from './HintTip'
import { SubPage } from './SubPage'

/**
 * 设置子页「插件网络代理」（M7b）。
 *
 * ## 为什么要二次确认
 *
 * 默认只绑 `127.0.0.1`，只有本机进程能访问；改绑 `0.0.0.0` 后同一局域网的
 * 设备都能连到这个端口。虽然仍要 token，但这是安全姿态上的实质变化，
 * 必须让用户看清再决定，而不是一个开关悄悄生效。
 *
 * ## 为什么把审计放在这里
 *
 * 代理出问题时，用户第一反应是「插件到底发了什么」。把最近的请求直接列出来，
 * 比让用户去翻日志快得多；审计只存在内存里，退出即清空。
 */
export function ProxyPanel({ onBack }: { onBack: () => void }) {
  const [status, setStatus] = useState<PluginProxyStatusDto | null>(null)
  const [audits, setAudits] = useState<PluginProxyAuditEntryDto[]>([])
  const [portInput, setPortInput] = useState('0')
  const [ipInput, setIpInput] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmRemote, setConfirmRemote] = useState(false)

  const applyStatus = (next: PluginProxyStatusDto) => {
    setStatus(next)
    setPortInput(String(next.port))
    setIpInput(next.ipAllowlist.join('\n'))
    setMessage(next.message)
    if (next.requiresConfirmation) setConfirmRemote(true)
  }

  const refresh = useCallback(async () => {
    try {
      const next = await bridge.call('plugin.proxy.status', undefined)
      applyStatus(next)
      const list = await bridge.call('plugin.proxy.audit', { limit: 50 })
      setAudits(list)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const configure = async (patch: {
    enabled: boolean
    host?: string
    port?: number
    remoteConfirmed?: boolean
    ipAllowlist?: string[]
  }) => {
    setBusy(true)
    try {
      const next = await bridge.call('plugin.proxy.configure', patch)
      applyStatus(next)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const parseIps = (): string[] =>
    ipInput
      .split(/[\n,，]/)
      .map((item) => item.trim())
      .filter(Boolean)

  const port = Number.parseInt(portInput, 10)

  if (!status) {
    return (
      <SubPage title="插件网络代理" onBack={onBack}>
        <p className="lb-hint">正在读取代理状态…</p>
      </SubPage>
    )
  }

  if (!status.available) {
    return (
      <SubPage title="插件网络代理" onBack={onBack}>
        <p className="lb-hint">{status.message || '当前环境没有装配代理端口。'}</p>
      </SubPage>
    )
  }

  return (
    <SubPage title="插件网络代理" onBack={onBack}>
      <Card>
        <div className="lb-settings-block-head">
          <div className="lb-section-heading">本地代理端口</div>
          <HintTip text="插件网页可以直接请求这个端口，由宿主按插件白名单转发。默认只允许本机访问；改绑局域网会放大暴露面，需要二次确认。" />
        </div>

        <div className="lb-settings-switchrow">
          <span>启用代理端口</span>
          <button
            className={'lb-switch' + (status.enabled ? ' lb-switch-on' : '')}
            onClick={() =>
              void configure({
                enabled: !status.enabled,
                host: status.host,
                port: Number.isFinite(port) ? port : 0,
                remoteConfirmed: status.remoteConfirmed,
                ipAllowlist: status.ipAllowlist,
              })
            }
            aria-label="启用代理端口"
            disabled={busy}
          >
            <span />
          </button>
        </div>

        <div className="lb-kv lb-mt-3">
          <div>
            <span>运行状态</span>
            <span>{status.running ? '监听中' : '已停用'}</span>
          </div>
          <div>
            <span>访问地址</span>
            <span className="lb-mono">{status.baseUrl ?? '未启动'}</span>
          </div>
          <div>
            <span>实际端口</span>
            <span className="lb-mono">{status.actualPort || '—'}</span>
          </div>
        </div>
      </Card>

      <Card>
        <div className="lb-settings-block-head">
          <div className="lb-section-heading">绑定范围</div>
          {!status.remote && (
            <HintTip text="只有本机进程能连到这个端口，插件直连也不需要额外开放防火墙。" />
          )}
        </div>
        <div className="lb-proxy-chips">
          <button
            className={'lb-btn' + (status.host === '127.0.0.1' ? ' lb-btn-primary' : '')}
            onClick={() =>
              void configure({
                enabled: status.enabled,
                host: '127.0.0.1',
                port: Number.isFinite(port) ? port : 0,
                remoteConfirmed: false,
                ipAllowlist: status.ipAllowlist,
              })
            }
            disabled={busy}
          >
            仅本机 127.0.0.1
          </button>
          <button
            className={'lb-btn' + (status.host === '0.0.0.0' ? ' lb-btn-primary' : '')}
            onClick={() => setConfirmRemote(true)}
            disabled={busy}
          >
            局域网 0.0.0.0
          </button>
        </div>
        {status.remote && (
          <p className="lb-hint lb-proxy-warn">
            已对局域网开放。请确认已配置令牌，必要时填写来源 IP 白名单。
          </p>
        )}

        <label className="lb-field lb-mt-3">
          <span>端口（0 表示随机分配）</span>
          <input
            type="number"
            min={0}
            max={65535}
            value={portInput}
            onChange={(event) => setPortInput(event.target.value)}
          />
        </label>
        <div className="lb-proxy-actions">
          <button
            className="lb-btn"
            disabled={busy}
            onClick={() =>
              void configure({
                enabled: status.enabled,
                host: status.host,
                port: Number.isFinite(port) ? port : 0,
                remoteConfirmed: status.remoteConfirmed,
                ipAllowlist: status.ipAllowlist,
              })
            }
          >
            保存端口
          </button>
        </div>

        {status.remote && (
          <>
            <div className="lb-settings-block-head lb-mt-3">
              <div className="lb-section-heading">来源 IP 白名单（可留空）</div>
              <HintTip text="一行一个 IP，例如 192.168.1.20。留空表示不限制来源，只靠令牌鉴权。" />
            </div>
            <label className="lb-field">
              <textarea
                rows={3}
                value={ipInput}
                onChange={(event) => setIpInput(event.target.value)}
                placeholder="192.168.1.20"
              />
            </label>
            <div className="lb-proxy-actions">
              <button
                className="lb-btn"
                disabled={busy}
                onClick={() =>
                  void configure({
                    enabled: status.enabled,
                    host: status.host,
                    port: Number.isFinite(port) ? port : 0,
                    remoteConfirmed: true,
                    ipAllowlist: parseIps(),
                  })
                }
              >
                保存来源白名单
              </button>
            </div>
          </>
        )}
      </Card>

      <Card>
        <div className="lb-settings-block-head">
          <div className="lb-section-heading">最近请求</div>
          <HintTip text="只记录经过代理端口的请求，保留最近 500 条，退出应用后清空。" />
        </div>
        <div className="lb-proxy-actions">
          <button className="lb-btn lb-btn-ghost" onClick={() => void refresh()} disabled={busy}>
            刷新
          </button>
        </div>
        {audits.length === 0 ? (
          <p className="lb-hint">还没有请求记录。</p>
        ) : (
          <div className="lb-proxy-audit">
            {audits.map((entry, index) => (
              <div className="lb-proxy-audit-row" key={`${entry.time}-${index}`}>
                <div className="lb-proxy-audit-head">
                  <span className="lb-pill">{entry.status}</span>
                  <span className="lb-mono">{entry.method}</span>
                  <span className="lb-hint">{new Date(entry.time).toLocaleString()}</span>
                </div>
                <div className="lb-mono lb-proxy-audit-url">{entry.url}</div>
                <div className="lb-hint">
                  {entry.pluginId}
                  {entry.error ? ` · ${entry.error}` : ''}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {message && (
        <div className="lb-toast">
          <span>{message}</span>
          <button className="lb-btn lb-btn-ghost lb-btn-mini" onClick={() => setMessage(null)}>
            知道了
          </button>
        </div>
      )}

      {confirmRemote && (
        <div className="lb-modal" role="dialog" aria-modal="true" onClick={() => setConfirmRemote(false)}>
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>允许局域网访问代理端口？</strong>
            </div>
            <div className="lb-hint">
              绑定 0.0.0.0 后，同一网络里的设备都能连到这个端口。请求仍需要插件令牌，
              但攻击面比仅本机大。建议同时配置来源 IP 白名单，并在不使用时停用。
            </div>
            <div className="lb-modal-actions">
              <button className="lb-btn" onClick={() => setConfirmRemote(false)}>
                取消
              </button>
              <button
                className="lb-btn lb-btn-primary"
                onClick={() => {
                  setConfirmRemote(false)
                  void configure({
                    enabled: true,
                    host: '0.0.0.0',
                    port: Number.isFinite(port) ? port : 0,
                    remoteConfirmed: true,
                    ipAllowlist: status.ipAllowlist,
                  })
                }}
              >
                我已了解，开放
              </button>
            </div>
          </div>
        </div>
      )}
    </SubPage>
  )
}
