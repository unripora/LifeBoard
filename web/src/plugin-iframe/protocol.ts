/**
 * 宿主 ⇄ iframe 的消息协议（M7）。
 *
 * ## 为什么自己定信封而不是直接转发
 *
 * iframe 是 `sandbox="allow-scripts"` 的不透明 origin，宿主与它之间没有任何
 * 共享对象，只能靠 `postMessage`。信封里带 `channelId`，是为了让同一页里的
 * 多张插件卡互不串消息；带 `requestId`，是为了让并发的调用各自拿到结果。
 *
 * ## 白名单
 *
 * iframe 只能调这里列出的方法。插件包是第三方内容，不能让它直接拿到
 * `plugin.uninstall` / `plugin.clearData` 之类会改宿主状态的方法。
 */
export const FRAME_FLAG = 1

export const ALLOWED_FRAME_METHODS = [
  'plugin.action',
  'plugin.session.submit',
  'http.fetch',
  // 扫码本身不读写宿主状态，仍开放给插件页；真正生效的约束是宿主侧确认：
  // PluginFrame 收到本方法后先弹确认条，用户点「允许扫码」才调用桥。
  // iframe 自报的「用户主动操作」不可信——插件页可以伪造一次点击。
  'barcode.scan',
  // 媒体播放（P2）：不经过桥，由宿主主文档的播放器执行——折叠 iframe 后声音不能断。
  // 域名白名单（manifest.httpAllowlist / 代理覆盖）仍在宿主侧校验，见 media/player.ts。
  'media.play',
  'media.pause',
  'media.resume',
  'media.stop',
  'media.seek',
  'media.state',
] as const

export type FrameMethod = (typeof ALLOWED_FRAME_METHODS)[number]

export function isAllowedFrameMethod(method: string): method is FrameMethod {
  return (ALLOWED_FRAME_METHODS as readonly string[]).includes(method)
}

/** 每个 iframe 一份的随机标识；不用插件 id，避免同插件多卡互相抢消息 */
export function createChannelId(): string {
  const bytes = new Uint8Array(8)
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256)
    }
  }
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}

/** iframe → 宿主 */
export interface FrameToHostMessage {
  lbf: number
  ch: string
  type: 'ready' | 'call' | 'resize'
  requestId?: string
  method?: string
  params?: unknown
  height?: number
}

/** 宿主 → iframe */
export interface HostToFrameMessage {
  lbf: number
  ch: string
  type: 'hello' | 'init' | 'event' | 'result'
  /**
   * `init` 消息的 payload 形如
   * `{pluginId, instanceId, title, proxy, config}`。
   *
   * `proxy` 是本地代理端点，`config` 是插件运行期配置（任意 JSON）；
   * 两者不可用时都为 null，页面照常启动。
   */
  payload?: unknown
  event?: string
  requestId?: string
  ok?: boolean
  result?: unknown
  error?: string
}

/** 一个请求从发出到卸载的最长等待；超时后 iframe 侧会收到错误而不是永远 pending */
export const FRAME_CALL_TIMEOUT_MS = 30_000
