import { useCallback, useEffect, useState } from 'react'
import { bridge } from '../../bridge'
import type { SurfaceConfigDto, SurfaceProbeDto } from '../../bridge/types'
import { HintTip } from './HintTip'

/**
 * 插件详情页的「沉浸式页面」块。
 *
 * 有些插件支持沉浸页，但网页地址由用户自己部署（局域网后端），插件无从预知。
 * 这里统一收一份地址列表：进入沉浸页时宿主按它挑地址，开启自动测速后
 * 会并发探活、选最快的可达项。
 *
 * 地址只接受本机/私网 http(s)；配置会随多设备同步（同一套后端地址
 * 往往在手机与电脑上都要用）。
 */
export function PluginSurfaceBlock({ pluginId }: { pluginId: string }) {
  const [data, setData] = useState<SurfaceConfigDto | null>(null)
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [preferFastest, setPreferFastest] = useState(false)
  const [backBehavior, setBackBehavior] = useState<'minimize' | 'close'>('minimize')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [probe, setProbe] = useState<SurfaceProbeDto | null>(null)

  const load = useCallback(async () => {
    try {
      const config = await bridge.call('surface.config.get', { pluginId })
      setData(config)
      setText(config.urls.join('\n'))
      setPreferFastest(config.preferFastest)
      setBackBehavior(config.backBehavior === 'close' ? 'close' : 'minimize')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    }
  }, [pluginId])

  // 默认收起：展开才读配置，收起状态不发起桥调用
  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const save = async () => {
    setBusy(true)
    try {
      const urls = text
        .split(/[\n,，]/)
        .map((item) => item.trim())
        .filter(Boolean)
      const next = await bridge.call('surface.config.set', {
        pluginId,
        urls,
        preferFastest,
        backBehavior,
      })
      setData(next)
      setText(next.urls.join('\n'))
      setBackBehavior(next.backBehavior === 'close' ? 'close' : 'minimize')
      setProbe(null)
      setMessage(next.urls.length === 0 ? '已清空地址，将回退到插件自身声明' : '地址已保存')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const runProbe = async () => {
    setBusy(true)
    try {
      const result = await bridge.call('surface.probe', { pluginId })
      setProbe(result)
      setMessage(result.note ?? (result.pickedUrl ? `最快地址：${result.pickedUrl}` : '没有可达地址'))
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <details
      className="lb-block"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>沉浸式页面</summary>

      <label className="lb-field">
        <span>
          网页地址（最多 {data?.maxUrls ?? 5} 条）
          <HintTip text="插件支持全屏打开网页时，这里填写它可用的地址，一行一个。只接受本机/私网 http(s) 地址，会随多设备同步。" />
        </span>
        <textarea
          rows={3}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="http://192.168.1.8:8080"
        />
      </label>

      <label className="lb-row lb-mt-2">
        <input
          type="checkbox"
          checked={preferFastest}
          onChange={(event) => setPreferFastest(event.target.checked)}
        />
        <span>进入时自动测速，选最快的可达地址</span>
      </label>

      <label className="lb-field lb-mt-2">
        <span>
          返回手势（页面回到首页后连续返回两次）
          <HintTip text="安卓返回手势会先在网页历史里后退；已经在首页时，连续返回两次才执行这里的动作。" />
        </span>
        <select
          value={backBehavior}
          onChange={(event) => setBackBehavior(event.target.value === 'close' ? 'close' : 'minimize')}
        >
          <option value="minimize">最小化到应用（默认）</option>
          <option value="close">关闭沉浸页</option>
        </select>
      </label>

      {probe && probe.candidates.length > 0 && (
        <div className="lb-surface-probe">
          {probe.candidates.map((item) => (
            <div className="lb-surface-probe-row" key={item.url}>
              <span className={`lb-pill${item.ok ? '' : ' lb-pill-danger'}`}>
                {item.ok ? `${item.ms} ms` : '不可达'}
              </span>
              <span className="lb-mono">{item.url}</span>
            </div>
          ))}
        </div>
      )}

      <div className="lb-network-actions">
        <button className="lb-btn lb-btn-primary" disabled={busy} onClick={() => void save()}>
          保存
        </button>
        <button
          className="lb-btn"
          disabled={busy || (data?.urls.length ?? 0) === 0}
          onClick={() => void runProbe()}
        >
          立即测速
        </button>
      </div>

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
