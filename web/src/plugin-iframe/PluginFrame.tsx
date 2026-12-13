import { useEffect, useMemo, useRef, useState } from 'react'
import { bridge } from '../bridge'
import type { BridgeMethod } from '../bridge/types'
import { handleMediaCall, isMediaMethod } from '../media/player'
import {
  FRAME_FLAG,
  createChannelId,
  isAllowedFrameMethod,
  type FrameToHostMessage,
  type HostToFrameMessage,
} from './protocol'

/**
 * 插件网页的协议 origin。
 *
 * Windows/WebView2 只认 http(s)，Tauri 把自定义 scheme `lbplugin` 映射成这个
 * host，Rust 侧只看 `uri.path()`，所以这里写死是对的。换平台时只改这一处。
 */
export const PLUGIN_ORIGIN = 'http://lbplugin.localhost'

export function pluginPageUrl(pluginId: string): string {
  return `${PLUGIN_ORIGIN}/${pluginId}/index.html`
}

/**
 * 入口地址校验：只放行本机 / 私网 http(s)。
 *
 * 核心已在 `plugin_header` 校验过顶栏卡片，这里是插件节点树的同一道闸：
 * 节点数据不经核心，不能让一个按钮把任意公网站点铺进沉浸层。
 */
export function isPrivateHttpUrl(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim()
  if (!value || value.length > 512) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  const host = url.hostname.replace(/\.$/, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return value
  if (/^127\.\d+\.\d+\.\d+$/.test(host)) return value
  if (/^10\.\d+\.\d+\.\d+$/.test(host)) return value
  if (/^192\.168\.\d+\.\d+$/.test(host)) return value
  const private172 = /^172\.(\d+)\.\d+\.\d+$/.exec(host)
  if (private172) {
    const second = Number(private172[1])
    if (second >= 16 && second <= 31) return value
  }
  if (host === '::1' || host === '[::1]') return value
  return null
}

/** 宿主侧待确认的扫码请求；iframe 只能给出 requestId 和 continuous */
interface PendingScan {
  requestId: string
  continuous: boolean
}

/**
 * 插件网页容器（M7）。
 *
 * ## 加载方式
 *
 * iframe 的 `src` 指向宿主自定义协议 `http://lbplugin.localhost/<pluginId>/index.html`，
 * Rust 侧从插件归档里按路径取文件（见 `src-tauri/src/plugins/protocol.rs`）。
 * 因此插件网页就是**一个真站点**：相对路径的 CSS/JS/图片/字体、ES module、
 * 动态 import 全部可用，Vite/React 的构建产物丢进 `web/` 就能跑。
 *
 * 早期版本把整页内联成字符串塞 `srcDoc`：那样相对路径失效、module 无法工作，
 * 且要受 1.5 MB 内联上限约束。已废弃。
 *
 * ## 隔离
 *
 * `sandbox="allow-scripts"` 且**不加** `allow-same-origin`：文档是 opaque origin，
 * 读不到宿主的 DOM、localStorage、cookie，也不能把宿主页面导航走，插件之间也互不可见。
 * 代价是该 origin 下 `localStorage` / Cookie 不可用（要持久化必须走宿主），
 * 以此换零串扰。
 *
 * ## 代理
 *
 * iframe 里只有 `window.lifeboard.call` 一种出口，宿主的白名单在
 * `protocol.ts`。`pluginId` 一律由这里覆盖，插件无法冒用别的身份。
 *
 * ## 扫码确认
 *
 * `barcode.scan` 仍在白名单里，但不会由 iframe 的调用直接落到桥上：宿主先
 * 在本卡底部弹一条确认条，用户点「允许扫码」后才真正调用。iframe 自报的
 * 「用户主动操作」不可信（插件完全可以伪造），同意与否只能由宿主判断。
 */
export function PluginFrame({
  pluginId,
  instanceId = '',
  title,
  fill = false,
  external,
}: {
  pluginId: string
  /** 当前账号实例；默认实例为空串 */
  instanceId?: string
  title?: string
  /** 沉浸式覆盖层用：iframe 铺满容器，忽略页面的 resize 上报 */
  fill?: boolean
  /**
   * 插件声明的外部网址（manifest `web.external`）。
   *
   * 指向它时 iframe **不挂 sandbox**：这个页面不是插件包里的资源，而是另一套
   * 完整应用（自带登录、存储、播放器）。挂了 sandbox 它就没有 origin，
   * localStorage / Cookie 全废，登录和播放都会坏——这正是要放开的那一处。
   * 宿主只为包内页面启用插件桥；外部网页不握手、不接收令牌，也不能代理插件调用。
   * 地址的主机白名单在 manifest 解析时已校验（本机/私网）。
   */
  external?: string | null
}) {
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const destroyed = useRef(false)
  const channel = useMemo(() => createChannelId(), [])
  // 先给一个够放下一张自绘卡的高度；页面报告更精确的值后再收放，
  // 避免首帧只露半张、用户以为内容被截断
  const [height, setHeight] = useState(340)
  const [error, setError] = useState<string | null>(null)
  // 待确认的扫码请求：同一时刻最多一个
  const [pendingScan, setPendingScan] = useState<PendingScan | null>(null)
  const pendingScanRef = useRef<PendingScan | null>(null)
  // 用户已同意、桥调用尚未返回时也算占用，避免连续两次扫码同时拉起相机
  const scanningRef = useRef(false)
  // 回包函数在 effect 里创建（要用最新的 frame 与 channel），这里留一个稳定入口
  const replyRef = useRef<
    (requestId: string, ok: boolean, result?: unknown, message?: string) => void
  >(() => {})

  const settlePendingScan = (message: string) => {
    const pending = pendingScanRef.current
    if (!pending) return
    pendingScanRef.current = null
    setPendingScan(null)
    replyRef.current(pending.requestId, false, undefined, message)
  }

  const approveScan = () => {
    const pending = pendingScanRef.current
    if (!pending) return
    pendingScanRef.current = null
    setPendingScan(null)
    scanningRef.current = true
    // 只在这里调用桥：参数由宿主重新组装，iframe 的 params 只取 continuous
    const params = { continuous: pending.continuous, pluginId }
    const reply = replyRef.current
    void bridge
      .call('barcode.scan', params as never)
      .then((result) => reply(pending.requestId, true, result))
      .catch((cause: unknown) => {
        reply(
          pending.requestId,
          false,
          undefined,
          cause instanceof Error ? cause.message : String(cause),
        )
      })
      .finally(() => {
        scanningRef.current = false
      })
  }

  const cancelScan = () => settlePendingScan('用户取消了扫码')

  // 页面地址一旦变化（换插件），旧页的待确认请求已无处回包：一并作废
  useEffect(
    () => () => settlePendingScan('插件页面已更新，扫码请求已取消'),
    [pluginId, instanceId],
  )

  const externalUrl = external?.trim() ? external.trim() : null
  const src = useMemo(
    () => externalUrl ?? pluginPageUrl(pluginId),
    [externalUrl, pluginId],
  )

  useEffect(() => {
    destroyed.current = false
    let disposed = false
    replyRef.current = () => {}
    // 外部站点拥有自己的脚本和导航，不能继承插件身份、代理令牌或事件通道。
    if (externalUrl) return

    // StrictMode 下首次挂载后立刻会跑一次 cleanup，而 cleanup 把 iframe 导航到了
    // about:blank（为了尽早释放旧文档）。React 认为 `src` 属性值没变、不会重设，
    // 于是文档永远停在空白页。这里显式再赋一次，保证挂载后文档与属性一致。
    const mounted = frameRef.current
    if (mounted) mounted.src = src

    const post = (message: Partial<HostToFrameMessage>) => {
      if (disposed) return
      const target = frameRef.current?.contentWindow
      if (!target) return
      target.postMessage({ ...message, lbf: FRAME_FLAG, ch: channel }, '*')
    }

    const reply = (requestId: string, ok: boolean, result?: unknown, message?: string) => {
      // 组件已卸载就不必再回消息；避免把结果投给已经换掉的页面
      if (destroyed.current) return
      post({ type: 'result', requestId, ok, result, error: message })
    }
    replyRef.current = reply

    // 扫码请求先挂起等用户确认，不在这里直接调桥
    const requestScan = (requestId: string, params: unknown) => {
      if (pendingScanRef.current) {
        reply(requestId, false, undefined, '已有扫码请求待确认')
        return
      }
      if (scanningRef.current) {
        reply(requestId, false, undefined, '已有扫码请求处理中')
        return
      }
      const pending: PendingScan = {
        requestId,
        continuous: (params as { continuous?: unknown } | null)?.continuous === true,
      }
      pendingScanRef.current = pending
      setPendingScan(pending)
    }

    const handleCall = async (data: FrameToHostMessage) => {
      const requestId = String(data.requestId ?? '')
      const method = String(data.method ?? '')
      if (!isAllowedFrameMethod(method)) {
        reply(requestId, false, undefined, 'METHOD_NOT_ALLOWED')
        return
      }
      // 扫码会拉起相机权限与扫码界面，必须经宿主确认后才落到桥上
      if (method === 'barcode.scan') {
        requestScan(requestId, data.params)
        return
      }
      // 媒体播放不进桥：播放器挂在宿主主文档，折叠后仍然活着。
      // pluginId 一律用宿主掌握的这一个，插件无法冒充别的包去播。
      if (isMediaMethod(method)) {
        try {
          const result = await handleMediaCall(method, data.params, pluginId)
          reply(requestId, true, result)
        } catch (cause) {
          reply(requestId, false, undefined, cause instanceof Error ? cause.message : String(cause))
        }
        return
      }
      // pluginId / instanceId 一律由宿主覆盖：插件无法冒用别的账号
      const params = {
        ...(data.params as Record<string, unknown> | null),
        pluginId,
        instanceId,
      }
      try {
        // 方法名已过白名单，参数形状由各自的桥方法校验
        const result = await bridge.call(method as BridgeMethod, params as never)
        reply(requestId, true, result)
      } catch (cause) {
        reply(requestId, false, undefined, cause instanceof Error ? cause.message : String(cause))
      }
    }

    const sendInit = async () => {
      // 运行期配置与代理状态并行请求：配置失败/超时只是 null，不能拖住 init
      const configPromise = bridge
        .call('plugin.web.config', { pluginId, instanceId })
        .then((dto) => dto.config ?? null)
        .catch(() => null)
      // M7b：代理端口运行时把端点与令牌一起下发；拿不到就传 null，
      // 插件仍可走 lifeboard.call('http.fetch')
      let proxy: { url: string; token: string } | null = null
      try {
        const status = await bridge.call('plugin.proxy.status', undefined)
        if (disposed) return
        if (status.available && status.running && status.baseUrl) {
          const token = await bridge.call('plugin.proxy.token', { pluginId })
          if (token.token) proxy = { url: status.baseUrl, token: token.token }
        }
      } catch {
        // 代理不可用不阻塞页面
      }
      const config = await configPromise
      if (disposed) return
      post({
        type: 'init',
        payload: { pluginId, instanceId, title: title ?? '', proxy, config },
      })
    }

    const onMessage = (event: MessageEvent) => {
      if (disposed) return
      if (event.source !== frameRef.current?.contentWindow) return
      const data = event.data as FrameToHostMessage | null
      if (!data || data.lbf !== FRAME_FLAG || data.ch !== channel) return
      if (data.type === 'ready') {
        void sendInit()
        return
      }
      if (data.type === 'resize') {
        // 全屏模式高度由容器决定，忽略页面自报高度，避免覆盖层被撑出滚动条
        if (fill) return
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
      // 取消宿主待确认状态，并先关闭旧流程的发送出口：切换后的文档不能
      // 接收旧页回包。旧文档中的等待随销毁或自身超时结束。
      disposed = true
      settlePendingScan('插件已切换，扫码请求已取消')
      destroyed.current = true
      window.removeEventListener('message', onMessage)
      unsubscribe()
    }
  }, [channel, pluginId, instanceId, src, title, fill, externalUrl])

  return (
    <div className={`lb-frame${fill ? ' lb-frame-fill' : ''}`}>
      <iframe
        ref={frameRef}
        className="lb-frame-body"
        title={title ?? `插件 ${pluginId}`}
        // 外部网址那一支刻意不挂 sandbox：它要自己的 origin（见 external 注释）
        sandbox={externalUrl ? undefined : 'allow-scripts'}
        allow={
          externalUrl
            ? 'autoplay; fullscreen; encrypted-media; picture-in-picture; clipboard-write; web-share'
            : undefined
        }
        referrerPolicy={externalUrl ? undefined : 'no-referrer'}
        src={src}
        style={fill ? undefined : { height }}
        onLoad={() => {
          if (externalUrl) return
          frameRef.current?.contentWindow?.postMessage(
            { lbf: FRAME_FLAG, ch: channel, type: 'hello' },
            '*',
          )
        }}
        onError={() => setError(externalUrl ? '外部网页加载失败' : '插件页面加载失败')}
      />
      {pendingScan ? (
        <div className="lb-frame-confirm" role="alertdialog" aria-label="插件请求使用相机扫码">
          <div className="lb-frame-confirm-text">
            <span className="lb-frame-confirm-title">插件请求使用相机扫码</span>
            <span className="lb-frame-confirm-hint">
              只有你点「允许扫码」，才会打开相机扫码界面
            </span>
          </div>
          <div className="lb-frame-confirm-actions">
            <button type="button" className="lb-btn" onClick={cancelScan}>
              取消
            </button>
            <button type="button" className="lb-btn lb-btn-primary" onClick={approveScan}>
              允许扫码
            </button>
          </div>
        </div>
      ) : null}
      {error ? <div className="lb-frame-error">{error}</div> : null}
    </div>
  )
}
