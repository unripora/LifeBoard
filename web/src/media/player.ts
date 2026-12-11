import { create } from 'zustand'
import { bridge } from '../bridge'

/**
 * 宿主侧媒体播放器（P2 / S1，桌面先行）。
 *
 * ## 为什么在宿主主文档里
 *
 * 折叠会卸载插件 iframe（`store/surface.ts` 的 `foreground → collapsed`），iframe 里的
 * `<audio>` 与插件 JS 持有的播放上下文都会随文档销毁。播放器只能挂在**不参与折叠**
 * 的主文档上，也因此桌面端不需要 Rust 音频栈。
 *
 * ## 一个播放器，每插件一份挂起快照
 *
 * 同一时刻只有一个 `HTMLAudioElement`，但每个插件可以有一份「暂停在哪」的快照
 * （`Suspended`）。被别的插件抢占时按策略 A 暂停并记位置，回到原插件时重新加载、
 * seek 回原位再续播；用户自己按的暂停回来**不**自动播（`pausedBy` 区分）。
 *
 * ## 域名白名单必须自己做
 *
 * `<audio src>` 走浏览器网络栈，**绕开** `ctx.http` 的白名单校验
 * （`src-tauri/src/plugins/web.rs`）。这里在设 `src` 之前按 `plugin.proxy.allowlist`
 * 的 `effective` 比对域名，规则与 Rust `host_allowed` 一致（`*.` 通配 + 精确匹配）。
 * 拿不到白名单时**一律拒绝**（fail-closed）：宁可播不了，也不给插件开一个不受控的出网口。
 *
 * ## 已知平台差异
 *
 * `headers`（Referer / Cookie 防盗链）在 `HTMLAudioElement` 上**无法设置**，桌面端接受
 * 字段但不生效（Android ExoPlayer 在数据源层支持）。需要防盗链头的音源在桌面端会失败，
 * 属已知限制，见 `协作/P2_后台媒体落地清单.md`。
 */

export type MediaStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'error'

/** 暂停来源：被别的插件抢占 / 用户自己按的 */
export type MediaPauseReason = 'switch' | 'user'

/** iframe 可调的方法名；宿主在 `PluginFrame` 里拦截，不进 Rust 桥 */
export const MEDIA_METHODS = [
  'media.play',
  'media.pause',
  'media.resume',
  'media.stop',
  'media.seek',
  'media.state',
] as const

export type MediaMethod = (typeof MEDIA_METHODS)[number]

export function isMediaMethod(method: string): method is MediaMethod {
  return (MEDIA_METHODS as readonly string[]).includes(method)
}

export interface MediaRequest {
  /** 直链。只接受 https / data / blob；域名必须命中插件白名单 */
  url: string
  /** 防盗链头；桌面端无法设置，保留字段给 Android */
  headers?: Record<string, string>
  title: string
  artist?: string
  artworkUrl?: string
  durationMs?: number
}

export type MediaErrorCode =
  | 'MEDIA_BAD_REQUEST'
  | 'MEDIA_UNSUPPORTED'
  | 'MEDIA_FORBIDDEN'
  | 'MEDIA_LOAD_FAILED'
  | 'MEDIA_NO_SESSION'

export class MediaError extends Error {
  readonly code: MediaErrorCode

  constructor(code: MediaErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = 'MediaError'
    this.code = code
  }
}

function fail(code: MediaErrorCode, message: string): never {
  throw new MediaError(code, message)
}

/** 浮标与卡片订阅的快照 */
export interface MediaSnapshot {
  pluginId: string | null
  sessionId: string | null
  title: string | null
  artist: string | null
  artworkUrl: string | null
  status: MediaStatus
  positionMs: number
  durationMs: number | null
  error: string | null
  pausedBy: MediaPauseReason | null
}

const EMPTY: MediaSnapshot = {
  pluginId: null,
  sessionId: null,
  title: null,
  artist: null,
  artworkUrl: null,
  status: 'idle',
  positionMs: 0,
  durationMs: null,
  error: null,
  pausedBy: null,
}

export const useMedia = create<MediaSnapshot>(() => EMPTY)

/** 每插件的挂起快照：回到这个插件时从这里恢复 */
interface Suspended {
  request: MediaRequest
  positionMs: number
  pausedBy: MediaPauseReason
}

const suspended = new Map<string, Suspended>()

/** 当前正在播放的请求（挂起时要把 url 一起存进快照） */
let currentRequest: MediaRequest | null = null

/**
 * 当前会话号。异步回包、audio 事件都可能晚于一次切换，
 * 只有会话号一致才算「属于现在这首歌」。
 */
let activeSession = 0
/** 等待白名单的请求尚未创建媒体会话，仍须能被停止、切换或较新请求作废。 */
let pendingStart: { pluginId: string } | null = null

let audio: HTMLAudioElement | null = null
let lastTimeUpdate = 0
/**
 * 元素是否还属于「当前活动会话」。
 *
 * 媒体事件是排队投递的：`releaseElement()` 之后仍可能收到一次 pause / timeupdate，
 * 若不加这道闸，刚记住的暂停位置会被迟到的 timeupdate 冲成 0。挂起、换源、停止
 * 一律先把它置 false。
 */
let elementLive = false

/** 白名单缓存：一次进入可能连点几首歌，不必每次过桥 */
const ALLOW_TTL_MS = 5 * 60_000
const allowCache = new Map<string, { entries: string[]; at: number }>()
const allowPending = new Map<string, Promise<string[]>>()

/**
 * 是否由 Android 原生播放器（Media3）承载。
 *
 * `null` 表示还没探测过；桌面壳没有该方法，探测失败即回落 `HTMLAudioElement`。
 * 一旦确定就缓存：同一进程内不会在两种真源之间来回切。
 */
let nativeSupported: boolean | null = null
let nativeEventsBound = false

/**
 * 探测原生播放能力；可用时订阅 `media.state` 事件。
 *
 * Android 的播放真源在 Media3 前台服务里，Web 只发动作、收状态；
 * 桌面端保持原有的 `HTMLAudioElement` 单例。
 */
async function nativeAvailable(): Promise<boolean> {
  if (nativeSupported !== null) return nativeSupported
  try {
    await bridge.call('media.native.available', undefined)
    nativeSupported = true
    bindNativeEvents()
  } catch {
    nativeSupported = false
    // 桌面壳没有原生播放器，但接入了系统媒体键（SMTC）
    bindDesktopCommands()
  }
  return nativeSupported
}

function bindNativeEvents(): void {
  if (nativeEventsBound) return
  nativeEventsBound = true
  bridge.on('media.state', (payload) => applyNativeState(payload))
}

/**
 * 桌面端的系统媒体键：壳层把播放/暂停/停止转成 `media.command`，
 * 这里作用到当前正在播放的插件会话上。播放真源仍是 `HTMLAudioElement`。
 */
let desktopCommandsBound = false

function bindDesktopCommands(): void {
  if (desktopCommandsBound) return
  desktopCommandsBound = true
  bridge.on('media.command', (payload) => {
    const command = (payload as { command?: unknown } | null)?.command
    const pluginId = useMedia.getState().pluginId
    if (!pluginId) return
    if (command === 'play') void resume(pluginId)
    else if (command === 'pause') pause(pluginId, 'user')
    else if (command === 'stop') stop(pluginId)
  })
}

function numberField(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : null
}

/** 把原生状态镜像到同一份 store，浮标与卡片无需区分真源。 */
function applyNativeState(raw: unknown): void {
  const value = (raw ?? {}) as Record<string, unknown>
  const state = useMedia.getState()
  if (!state.pluginId) return
  // 新宿主会回传会话号；旧宿主没有此字段时继续兼容原状态协议。
  if ('sessionId' in value && value.sessionId !== state.sessionId) return
  const status = typeof value.status === 'string' ? (value.status as MediaStatus) : 'idle'
  if (status === 'idle') {
    useMedia.setState({ ...EMPTY })
    return
  }
  const positionMs = numberField(value.positionMs) ?? state.positionMs
  const durationMs = numberField(value.durationMs)
  const error = typeof value.error === 'string' && value.error ? value.error : null
  useMedia.setState({
    status,
    positionMs,
    durationMs: durationMs ?? state.durationMs,
    error,
    pausedBy: status === 'playing' ? null : state.pausedBy,
  })
  // 播完视为可重播：与 HTMLAudioElement 的 ended 行为保持一致
  if (status === 'ended' && currentRequest) {
    suspended.set(state.pluginId, { request: currentRequest, positionMs: 0, pausedBy: 'user' })
  }
}

/** data: / blob: 的内联上限，超过就没必要塞进 audio */
const MAX_INLINE_URL = 4 * 1024 * 1024

/** 与 Rust `host_allowed` 同口径：`*.` 前缀按后缀匹配，其余精确匹配 */
function hostAllowed(host: string, entries: string[]): boolean {
  const target = host.toLowerCase()
  return entries.some((entry) => {
    const rule = entry.trim().toLowerCase()
    if (!rule) return false
    const suffix = rule.startsWith('*.') ? rule.slice(2) : null
    return suffix ? target.endsWith(`.${suffix}`) : target === rule
  })
}

/**
 * 取插件生效中的域名白名单。
 *
 * 来源是 `plugin.proxy.allowlist` 的 `effective`（manifest 的 `httpAllowlist` 或用户覆盖），
 * 与插件网页、`http.fetch` 用的是同一份，用户在代理设置里放宽，媒体也跟着放宽。
 */
async function allowlistOf(pluginId: string): Promise<string[]> {
  const hit = allowCache.get(pluginId)
  if (hit && Date.now() - hit.at < ALLOW_TTL_MS) return hit.entries
  const inflight = allowPending.get(pluginId)
  if (inflight) return inflight

  const task = bridge
    .call('plugin.proxy.allowlist', { pluginId })
    .then((dto) => {
      const entries = Array.isArray(dto?.effective)
        ? dto.effective.filter((item): item is string => typeof item === 'string')
        : []
      allowCache.set(pluginId, { entries, at: Date.now() })
      return entries
    })
    .catch(() => {
      // 取不到就不放行：白名单缺失时任何远程地址都可能被当成合法
      return []
    })
    .finally(() => {
      allowPending.delete(pluginId)
    })

  allowPending.set(pluginId, task)
  return task
}

/** 校验 url：只放 https（命中白名单）与内联 data/blob */
function checkUrl(raw: string, allow: string[]): void {
  if (!raw) fail('MEDIA_BAD_REQUEST', '缺少 url')
  if (raw.length > MAX_INLINE_URL) fail('MEDIA_BAD_REQUEST', 'url 过长')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    fail('MEDIA_BAD_REQUEST', 'url 不是合法地址')
  }
  const protocol = url.protocol.toLowerCase()
  if (protocol === 'data:' || protocol === 'blob:') return
  if (protocol !== 'https:') {
    fail('MEDIA_UNSUPPORTED', `只支持 https / data / blob，收到 ${protocol}`)
  }
  if (allow.length === 0) {
    fail('MEDIA_FORBIDDEN', '插件未声明 httpAllowlist，拒绝全部远程媒体')
  }
  const host = url.hostname.toLowerCase()
  if (!hostAllowed(host, allow)) {
    fail('MEDIA_FORBIDDEN', `${host} 不在插件白名单（可用：${allow.join(', ')}）`)
  }
}

function normalizeRequest(raw: unknown): MediaRequest {
  const value = (raw ?? {}) as Record<string, unknown>
  const url = typeof value.url === 'string' ? value.url.trim() : ''
  const title = typeof value.title === 'string' ? value.title.trim() : ''
  if (!title) fail('MEDIA_BAD_REQUEST', '缺少 title（浮标要显示曲名）')
  const artist = typeof value.artist === 'string' ? value.artist.trim() : undefined
  const artworkUrl = typeof value.artworkUrl === 'string' ? value.artworkUrl.trim() : undefined
  const durationMs =
    typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs > 0
      ? Math.round(value.durationMs)
      : undefined
  const headers =
    value.headers && typeof value.headers === 'object'
      ? Object.fromEntries(
          Object.entries(value.headers as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        )
      : undefined
  return { url, title, artist, artworkUrl, durationMs, headers }
}

function ensureAudio(): HTMLAudioElement {
  if (audio) return audio
  const element = document.createElement('audio')
  element.preload = 'auto'
  element.style.display = 'none'
  element.setAttribute('data-lifeboard-media', '')
  document.body.appendChild(element)

  element.addEventListener('playing', () => {
    if (!elementLive) return
    useMedia.setState({ status: 'playing', pausedBy: null, error: null })
  })

  element.addEventListener('pause', () => {
    // 挂起/换源/停止都会触发 pause，那些路径自己写状态，这里只处理用户按暂停
    if (!elementLive) return
    const status = useMedia.getState().status
    if (status === 'error' || status === 'ended' || status === 'loading') return
    useMedia.setState({ status: 'paused' })
  })

  element.addEventListener('ended', () => {
    if (!elementLive) return
    const durationMs = Number.isFinite(element.duration)
      ? Math.round(element.duration * 1000)
      : null
    useMedia.setState({
      status: 'ended',
      positionMs: durationMs ?? useMedia.getState().positionMs,
      durationMs,
      pausedBy: null,
    })
    const pluginId = useMedia.getState().pluginId
    if (pluginId) {
      // 播完视为可重播：下次回到这个插件从头开始，而不是卡在末尾
      suspended.set(pluginId, {
        request: currentRequest ?? { url: element.src, title: useMedia.getState().title ?? pluginId },
        positionMs: 0,
        pausedBy: 'user',
      })
    }
  })

  element.addEventListener('loadedmetadata', () => {
    if (!elementLive) return
    if (!Number.isFinite(element.duration)) return
    const durationMs = Math.round(element.duration * 1000)
    const declared = useMedia.getState().durationMs
    // 直播流 duration 是 Infinity，保留插件声明的值
    useMedia.setState({ durationMs: Number.isFinite(element.duration) ? durationMs : declared })
  })

  element.addEventListener('timeupdate', () => {
    if (!elementLive) return
    // 500ms 节流：浮标只要秒级进度，没必要按帧刷 React
    const now = Date.now()
    if (now - lastTimeUpdate < 500) return
    lastTimeUpdate = now
    useMedia.setState({ positionMs: Math.round(element.currentTime * 1000) })
  })

  element.addEventListener('error', () => {
    if (!elementLive) return
    const code = element.error?.code
    const reason =
      code === 1
        ? '播放被中止'
        : code === 2
          ? '网络错误，音频抓不下来'
          : code === 3
            ? '音频解码失败（格式不被支持）'
            : code === 4
              ? '音频地址不可用或格式不支持'
              : '播放失败'
    releaseElement()
    useMedia.setState({ status: 'error', error: reason, pausedBy: null })
  })

  audio = element
  return element
}

/** 出错后清空 src：否则 WebView 会对着同一个坏地址反复重试 */
function releaseElement(): void {
  // 先关闸再 pause：pause 事件是排队投递的，让它在到达时看到「已不是活动会话」
  elementLive = false
  if (!audio) return
  audio.pause()
  audio.removeAttribute('src')
  audio.load()
}

/**
 * 开始一个新的播放会话。
 *
 * `startAtMs` 用于「回到被抢占的插件」：先设源再 seek，避免先从头播一声再跳。
 * `autoplay=false` 时只加载并停在 `startAtMs`，供「用户自己暂停过」的会话恢复。
 */
async function start(
  pluginId: string,
  request: MediaRequest,
  startAtMs = 0,
  autoplay = true,
): Promise<{ sessionId: string }> {
  const requestTicket = { pluginId }
  pendingStart = requestTicket
  const allow = await allowlistOf(pluginId)
  if (pendingStart !== requestTicket) fail('MEDIA_NO_SESSION', '本次播放已取消')
  checkUrl(request.url, allow)

  const native = await nativeAvailable()
  if (pendingStart !== requestTicket) fail('MEDIA_NO_SESSION', '本次播放已取消')
  pendingStart = null
  const session = ++activeSession
  const sessionId = `m${session.toString(36)}${Date.now().toString(36)}`

  // 切换音源前先停旧流并清空：留着旧 src 会让两首歌同时缓冲
  releaseElement()

  currentRequest = request
  suspended.delete(pluginId)
  lastTimeUpdate = 0

  useMedia.setState({
    pluginId,
    sessionId,
    title: request.title,
    artist: request.artist ?? null,
    artworkUrl: request.artworkUrl ?? null,
    status: autoplay ? 'loading' : 'paused',
    positionMs: startAtMs,
    durationMs: request.durationMs ?? null,
    error: null,
    pausedBy: autoplay ? null : 'user',
  })

  if (native) {
    // 播放真源在原生服务：Web 只发动作，后续状态由 media.state 事件镜像
    try {
      await bridge.call('media.native.play', {
        // 原生侧要按插件白名单再复核一次地址，缺 pluginId 会被拒绝
        pluginId,
        sessionId,
        url: request.url,
        title: request.title,
        artist: request.artist,
        artworkUrl: request.artworkUrl,
        startAtMs,
        autoplay,
      })
    } catch (cause) {
      if (session !== activeSession) return { sessionId }
      const message = cause instanceof Error ? cause.message : String(cause)
      useMedia.setState({ status: 'error', error: `播放失败：${message}`, pausedBy: null })
      fail('MEDIA_LOAD_FAILED', message)
    }
    return { sessionId }
  }

  const element = ensureAudio()
  element.src = request.url
  elementLive = true
  if (startAtMs > 0) {
    // Chromium 允许在 metadata 之前设置，会记成一次 pending seek
    element.currentTime = startAtMs / 1000
  }

  if (!autoplay) return { sessionId }

  try {
    await element.play()
  } catch (cause) {
    if (session !== activeSession) return { sessionId }
    releaseElement()
    const message = cause instanceof Error ? cause.message : String(cause)
    useMedia.setState({ status: 'error', error: `播放失败：${message}`, pausedBy: null })
    fail('MEDIA_LOAD_FAILED', message)
  }
  return { sessionId }
}

/** 把当前会话挂起并记下位置；`by` 决定回来后是否自动续播 */
function suspendCurrent(by: MediaPauseReason): void {
  const state = useMedia.getState()
  if (!state.pluginId || !currentRequest || state.status === 'idle') return
  if (state.status !== 'playing' && state.status !== 'loading' && state.status !== 'paused') return

  const positionMs =
    nativeSupported === true
      ? state.positionMs
      : audio && Number.isFinite(audio.currentTime)
        ? Math.round(audio.currentTime * 1000)
        : state.positionMs

  suspended.set(state.pluginId, { request: currentRequest, positionMs, pausedBy: by })
  activeSession += 1

  if (nativeSupported === true) {
    // 切换：真正停掉原生会话，避免旧流继续缓冲；用户暂停：保留会话以便瞬时恢复
    const method = by === 'switch' ? 'media.native.stop' : 'media.native.pause'
    void bridge.call(method, undefined).catch(() => undefined)
  } else if (by === 'switch') {
    // 真换插件：释放 src，别让旧流在后台继续缓冲
    releaseElement()
  } else {
    // 用户自己按的暂停：留着 src，继续时是瞬时的，不必重新加载
    audio?.pause()
  }

  useMedia.setState({
    status: 'paused',
    positionMs,
    pausedBy: by,
    sessionId: by === 'switch' ? null : state.sessionId,
  })
}

// ---------------------------------------------------------------------------
// 对外动作（宿主 UI 与 iframe 共用）
// ---------------------------------------------------------------------------

export async function play(pluginId: string, raw: unknown): Promise<{ sessionId: string }> {
  const request = normalizeRequest(raw)
  return start(pluginId, request, 0, true)
}

export function pause(pluginId: string, by: MediaPauseReason = 'user'): void {
  if (pendingStart?.pluginId === pluginId) pendingStart = null
  const state = useMedia.getState()
  if (state.pluginId !== pluginId) return
  if (state.status === 'idle' || state.status === 'error' || state.status === 'ended') return
  suspendCurrent(by)
}

export async function resume(pluginId: string): Promise<void> {
  const state = useMedia.getState()
  if (state.pluginId === pluginId) {
    if (state.status !== 'paused') return
    if (nativeSupported === true) {
      const snap = suspended.get(pluginId)
      if (!snap || snap.pausedBy === 'user') {
        const session = activeSession
        try {
          await bridge.call('media.native.resume', undefined)
          if (session !== activeSession) return
          suspended.delete(pluginId)
          useMedia.setState({ status: 'playing', pausedBy: null })
          return
        } catch {
          if (session !== activeSession) return
          // 原生会话已不可用（服务被回收），按快照重新加载
        }
      }
      if (snap) {
        suspended.delete(pluginId)
        await start(pluginId, snap.request, snap.positionMs, true)
        return
      }
      useMedia.setState({ status: 'error', error: '播放失败' })
      return
    }
    const snap = suspended.get(pluginId)
    suspended.delete(pluginId)
    // 用户暂停保留着 src：直接续播，不重新加载（真实流媒体重新加载会有几秒空白）
    if (snap && audio && audio.getAttribute('src') === snap.request.url) {
      audio.currentTime = snap.positionMs / 1000
      elementLive = true
      const session = activeSession
      try {
        await audio.play()
        if (session !== activeSession) return
        useMedia.setState({ status: 'playing', pausedBy: null, positionMs: snap.positionMs })
      } catch (cause) {
        if (session !== activeSession) return
        const message = cause instanceof Error ? cause.message : String(cause)
        releaseElement()
        useMedia.setState({ status: 'error', error: `播放失败：${message}` })
        fail('MEDIA_LOAD_FAILED', message)
      }
      return
    }
    if (snap) {
      await start(pluginId, snap.request, snap.positionMs, true)
      return
    }
    const session = activeSession
    try {
      await audio?.play()
    } catch {
      if (session === activeSession) useMedia.setState({ status: 'error', error: '播放失败' })
    }
    return
  }
  // 当前活动会话是别的插件：先把它按「抢占」挂起，再恢复目标插件
  suspendCurrent('switch')
  await restore(pluginId)
}

/** 回到某个插件：有挂起快照就续上，没有就什么都不做 */
export async function restore(pluginId: string): Promise<void> {
  const snap = suspended.get(pluginId)
  if (!snap) return
  suspended.delete(pluginId)
  await start(pluginId, snap.request, snap.positionMs, snap.pausedBy === 'switch')
}

export function stop(pluginId: string): void {
  if (pendingStart?.pluginId === pluginId) pendingStart = null
  const state = useMedia.getState()
  if (state.pluginId !== pluginId) {
    // 目标插件只是被挂起：丢掉快照即可
    suspended.delete(pluginId)
    return
  }
  if (nativeSupported === true) {
    void bridge.call('media.native.stop', undefined).catch(() => undefined)
  } else {
    suspendCurrent('user')
  }
  suspended.delete(pluginId)
  currentRequest = null
  if (nativeSupported !== true) releaseElement()
  activeSession += 1
  useMedia.setState({ ...EMPTY })
}

export function seek(pluginId: string, positionMs: number): void {
  const state = useMedia.getState()
  if (state.pluginId !== pluginId) {
    fail('MEDIA_NO_SESSION', '当前没有属于这个插件的播放会话')
  }
  if (!Number.isFinite(positionMs) || positionMs < 0) {
    fail('MEDIA_BAD_REQUEST', 'positionMs 必须是非负数')
  }
  if (nativeSupported === true) {
    void bridge
      .call('media.native.seek', { positionMs: Math.round(positionMs) })
      .catch(() => undefined)
    useMedia.setState({ positionMs: Math.round(positionMs) })
    return
  }
  if (!audio) {
    fail('MEDIA_NO_SESSION', '当前没有属于这个插件的播放会话')
  }
  audio.currentTime = positionMs / 1000
  useMedia.setState({ positionMs: Math.round(positionMs) })
}

export function stateOf(pluginId: string): {
  status: MediaStatus
  positionMs: number
  durationMs: number | null
  sessionId: string | null
  title: string | null
  error: string | null
} {
  const state = useMedia.getState()
  if (state.pluginId === pluginId) {
    return {
      status: state.status,
      positionMs: state.positionMs,
      durationMs: state.durationMs,
      sessionId: state.sessionId,
      title: state.title,
      error: state.error,
    }
  }
  const snap = suspended.get(pluginId)
  if (snap) {
    return {
      status: 'paused',
      positionMs: snap.positionMs,
      durationMs: null,
      sessionId: null,
      title: snap.request.title,
      error: null,
    }
  }
  return { status: 'idle', positionMs: 0, durationMs: null, sessionId: null, title: null, error: null }
}

/** 用户按了暂停：挂起并标成 user，回来后不自动播 */
export function pauseByUser(): void {
  const state = useMedia.getState()
  if (state.pluginId) pause(state.pluginId, 'user')
}

/** 用户在浮标上按播放：恢复当前插件（含被抢占的会话） */
export async function resumeCurrent(): Promise<void> {
  const state = useMedia.getState()
  if (!state.pluginId) return
  if (state.status === 'paused') {
    await resume(state.pluginId)
    return
  }
  if (state.status === 'error' || state.status === 'ended' || state.status === 'idle') {
    await restore(state.pluginId)
  }
}

/** 出错后重试：用记下的请求从失败位置重新加载（浮标的「重试」键） */
export async function retryCurrent(): Promise<void> {
  const state = useMedia.getState()
  if (!state.pluginId || !currentRequest) return
  const from = state.positionMs > 0 ? state.positionMs : 0
  await start(state.pluginId, currentRequest, from, true)
}

/** 停止当前插件的播放并丢掉快照（关闭沉浸页时调用） */
export function stopCurrent(): void {
  if (pendingStart) stop(pendingStart.pluginId)
  const state = useMedia.getState()
  if (state.pluginId) stop(state.pluginId)
}

/**
 * 抢占：进入别的插件前把当前会话挂起。
 *
 * 必须**同步**调用（在 `surface.enter` 的第一个 await 之前），否则授权检查与内存采样
 * 期间会出现「画面已经切到 B、A 还在响」的空窗。
 */
export function suspendOwner(nextPluginId: string | null): void {
  if (pendingStart && pendingStart.pluginId !== nextPluginId) pendingStart = null
  const state = useMedia.getState()
  if (!state.pluginId) return
  if (state.pluginId === nextPluginId) return
  if (state.status === 'playing' || state.status === 'loading') suspendCurrent('switch')
}

/** 宿主内部：把 iframe 的 media.* 调用翻译成播放器动作 */
export async function handleMediaCall(
  method: MediaMethod,
  params: unknown,
  pluginId: string,
): Promise<unknown> {
  switch (method) {
    case 'media.play':
      return play(pluginId, params)
    case 'media.pause':
      pause(pluginId, 'user')
      return { ok: true }
    case 'media.resume':
      await resume(pluginId)
      return { ok: true }
    case 'media.stop':
      stop(pluginId)
      return { ok: true }
    case 'media.seek': {
      const value = (params ?? {}) as { positionMs?: unknown }
      seek(pluginId, Number(value.positionMs))
      return { ok: true }
    }
    case 'media.state':
      return stateOf(pluginId)
    default:
      return fail('MEDIA_UNSUPPORTED', `未知媒体方法 ${String(method)}`)
  }
}
