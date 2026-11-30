import { useEffect, useMemo, useRef, useState } from 'react'
import { bridge } from '../bridge'
import type { BridgeMethod } from '../bridge/types'
import {
  FRAME_FLAG,
  createChannelId,
  isAllowedFrameMethod,
  type FrameToHostMessage,
  type HostToFrameMessage,
} from './protocol'
import { injectFrameRuntime } from './runtime'

/**
 * 插件网页容器（M7）。
 *
 * ## 隔离
 *
 * `sandbox="allow-scripts"` 且**不加** `allow-same-origin`：iframe 得到的是
 * 不透明 origin，读不到宿主的 DOM、localStorage、cookie，也不能把宿主页面
 * 导航走。代价是它也不能直接请求同包的相对资源，所以页面资源由宿主内联
 * （见 `SharedPluginWebBackend`）。
 *
 * ## 代理
 *
 * iframe 里只有 `window.lifeboard.call` 一种出口，宿主的白名单在
 * `protocol.ts`。`pluginId` 一律由这里覆盖，插件无法冒用别的身份。
 */
export function PluginFrame({
  pluginId,
  html,
  title,
}: {
  pluginId: string
  html: string
  title?: string
}) {
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const destroyed = useRef(false)
  const channel = useMemo(() => createChannelId(), [])
  // 先给一个够放下一张自绘卡的高度；页面报告更精确的值后再收放，
  // 避免首帧只露半张、用户以为内容被截断
  const [height, setHeight] = useState(340)
  const [error, setError] = useState<string | null>(null)

  const srcDoc = useMemo(() => injectFrameRuntime(html), [html])

  useEffect(() => {
    destroyed.current = false

    const post = (message: Partial<HostToFrameMessage>) => {
      const target = frameRef.current?.contentWindow
      if (!target) return
      target.postMessage({ ...message, lbf: FRAME_FLAG, ch: channel }, '*')
    }

    const reply = (requestId: string, ok: boolean, result?: unknown, message?: string) => {
      // 组件已卸载就不必再回消息；避免把结果投给已经换掉的页面
      if (destroyed.current) return
      post({ type: 'result', requestId, ok, result, error: message })
    }

    const handleCall = async (data: FrameToHostMessage) => {
      const requestId = String(data.requestId ?? '')
      const method = String(data.method ?? '')
      if (!isAllowedFrameMethod(method)) {
        reply(requestId, false, undefined, 'METHOD_NOT_ALLOWED')
        return
      }
      const params = { ...(data.params as Record<string, unknown> | null), pluginId }
      try {
        // 方法名已过白名单，参数形状由各自的桥方法校验
        const result = await bridge.call(method as BridgeMethod, params as never)
        reply(requestId, true, result)
      } catch (cause) {
        reply(requestId, false, undefined, cause instanceof Error ? cause.message : String(cause))
      }
    }

    const sendInit = async () => {
      // M7b：代理端口运行时把端点与令牌一起下发；拿不到就传 null，
      // 插件仍可走 lifeboard.call('http.fetch')
      let proxy: { url: string; token: string } | null = null
      try {
        const status = await bridge.call('plugin.proxy.status', undefined)
        if (status.available && status.running && status.baseUrl) {
          const token = await bridge.call('plugin.proxy.token', { pluginId })
          if (token.token) proxy = { url: status.baseUrl, token: token.token }
        }
      } catch {
        // 代理不可用不阻塞页面
      }
      post({ type: 'init', payload: { pluginId, title: title ?? '', proxy } })
    }

    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return
      const data = event.data as FrameToHostMessage | null
      if (!data || data.lbf !== FRAME_FLAG || data.ch !== channel) return
      if (data.type === 'ready') {
        void sendInit()
        return
      }
      if (data.type === 'resize') {
        const value = Number(data.height)
        if (Number.isFinite(value)) {
          setHeight(Math.max(120, Math.min(2400, Math.round(value))))
        }
        return
      }
      if (data.type === 'call') void handleCall(data)
    }

    window.addEventListener('message', onMessage)
    // 页面通常还没加载完，这一发会被丢弃；onLoad 里再发一次，两处保证不漏
    post({ type: 'hello' })

    const unsubscribe = bridge.on('plugin.live', (payload) => {
      const data = payload as { pluginId?: string } | null
      if (!data || data.pluginId !== pluginId) return
      post({ type: 'event', event: 'plugin.live', payload })
    })

    return () => {
      destroyed.current = true
      window.removeEventListener('message', onMessage)
      unsubscribe()
    }
  }, [channel, pluginId, title])

  return (
    <div className="lb-frame">
      <iframe
        ref={frameRef}
        className="lb-frame-body"
        title={title ?? `插件 ${pluginId}`}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        style={{ height }}
        onLoad={() => {
          frameRef.current?.contentWindow?.postMessage(
            { lbf: FRAME_FLAG, ch: channel, type: 'hello' },
            '*',
          )
        }}
        onError={() => setError('插件页面加载失败')}
      />
      {error ? <div className="lb-frame-error">{error}</div> : null}
    </div>
  )
}
