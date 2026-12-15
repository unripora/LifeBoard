import { useCallback, useEffect, useState } from 'react'
import { bridge } from '../../bridge'
import type { PluginProxyAllowlistDto } from '../../bridge/types'
import { HintTip } from './HintTip'
import { PluginProfilePicker } from './NetworkProfilesPanel'

/**
 * 插件详情页的「网络与代理」块（M7b）。
 *
 * ## 为什么要让用户改白名单
 *
 * 白名单写在插件 manifest 里，插件作者最清楚自己需要哪些域名；但用户可能
 * 只想放开某一个小接口，或者临时排查。覆盖值只存在本机，不修改包内容，
 * 「恢复默认」就是删掉覆盖。`http.fetch` 与本地代理端口共用这份生效值。
 */
export function PluginNetworkBlock({ pluginId }: { pluginId: string }) {
  const [data, setData] = useState<PluginProxyAllowlistDto | null>(null)
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [token, setToken] = useState('')
  const [showToken, setShowToken] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const [list, tokenDto] = await Promise.all([
        bridge.call('plugin.proxy.allowlist', { pluginId }),
        bridge.call('plugin.proxy.token', { pluginId }),
      ])
      setData(list)
      setText((list.override ?? list.manifest).join('\n'))
      setToken(tokenDto.token)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    }
  }, [pluginId])

  // 默认收起：这是排障信息，展开才读白名单与令牌，收起状态不发起桥调用
  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const saveAllowlist = async (reset: boolean) => {
    setBusy(true)
    try {
      const entries = reset
        ? []
        : text
            .split(/[\n,，]/)
            .map((item) => item.trim())
            .filter(Boolean)
      const next = await bridge.call('plugin.proxy.allowlist.set', {
        pluginId,
        entries,
        reset,
      })
      setData(next)
      setText((next.override ?? next.manifest).join('\n'))
      setMessage(reset ? '已恢复为插件声明的白名单' : '白名单已保存')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const rotateToken = async () => {
    setBusy(true)
    try {
      const next = await bridge.call('plugin.proxy.token', { pluginId, rotate: true })
      setToken(next.token)
      setShowToken(true)
      setMessage('令牌已重新生成；旧令牌立即失效')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const copyToken = async () => {
    try {
      if (!navigator.clipboard) throw new Error('no clipboard')
      await navigator.clipboard.writeText(token)
      setMessage('令牌已复制')
    } catch {
      setShowToken(true)
      setMessage('复制失败，请手动选择令牌文本')
    }
  }

  return (
    <details
      className="lb-block lb-network-block"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>网络与代理</summary>

      {open && <PluginProfilePicker key={pluginId} pluginId={pluginId} />}

      <div className="lb-kv">
        <div>
          <span>插件声明</span>
          <span className="lb-mono">
            {data ? (data.manifest.length === 0 ? '未声明（禁止联网）' : data.manifest.join('、')) : '…'}
          </span>
        </div>
        <div>
          <span>当前生效</span>
          <span className="lb-mono">
            {data ? (data.effective.length === 0 ? '无' : data.effective.join('、')) : '…'}
            {data?.overridden ? '（已覆盖）' : ''}
          </span>
        </div>
      </div>

      <label className="lb-field lb-mt-2">
        <span>
          生效白名单
          <HintTip text="一行一个域名，支持 `*.example.com` 形式的子域通配。只在本机保存，不修改插件包。" />
        </span>
        <textarea
          rows={3}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="example.com"
        />
      </label>
      <div className="lb-network-actions">
        <button className="lb-btn lb-btn-primary" disabled={busy} onClick={() => void saveAllowlist(false)}>
          保存覆盖
        </button>
        <button className="lb-btn lb-btn-ghost" disabled={busy} onClick={() => void saveAllowlist(true)}>
          恢复默认
        </button>
      </div>

      <div className="lb-settings-block-head" style={{ marginTop: 16 }}>
        <div className="lb-section-heading">代理令牌</div>
        <HintTip text="插件网页通过宿主注入的 `lifeboard.proxy.token` 自动拿到它，不需要手动复制。这里只用于局域网客户端调试。" />
      </div>
      <div className="lb-network-token">
        <code className="lb-mono lb-network-token-value">
          {showToken ? token || '—' : token ? '••••••••••••••••' : '—'}
        </code>
        <button className="lb-btn lb-btn-ghost lb-btn-mini" onClick={() => setShowToken((v) => !v)}>
          {showToken ? '隐藏' : '显示'}
        </button>
        <button className="lb-btn lb-btn-ghost lb-btn-mini" disabled={!token} onClick={() => void copyToken()}>
          复制
        </button>
        <button className="lb-btn lb-btn-mini" disabled={busy} onClick={() => void rotateToken()}>
          重新生成
        </button>
      </div>
      <p className="lb-hint lb-mt-2">重新生成后旧令牌立即失效。</p>

      {message && (
        <div className="lb-toast" style={{ marginTop: 10 }}>
          <span>{message}</span>
          <button className="lb-btn lb-btn-ghost lb-btn-mini" onClick={() => setMessage(null)}>
            知道了
          </button>
        </div>
      )}
    </details>
  )
}
