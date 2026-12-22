import { bridge } from '../bridge'
import type { SurfaceBadgePos, SurfaceMetrics } from './surfaceTypes'

/** 浮标尺寸（估算值，用于把位置夹在视口内；CSS 上按此上限约束） */
const BADGE_W = 196
const BADGE_H = 46
const BADGE_GAP = 10

/** 默认位置：右侧留一格间距，纵向避开顶栏 */
export const DEFAULT_BADGE_POS: SurfaceBadgePos = { right: 18, top: 96 }

/** 浮标位置的宿主设置键；全局基准位置，新会话据此依次错开 */
export const BADGE_POS_KEY = 'surface.badge.pos'

export const EMPTY_METRICS: SurfaceMetrics = {
  baselineMb: null,
  afterCollapseMb: null,
  savedMb: null,
  trimFreedMb: null,
  note: null,
}

/** 把位置夹进视口：留出边距，且不压住顶栏 */
export function clampBadgePos(pos: SurfaceBadgePos): SurfaceBadgePos {
  if (typeof window === 'undefined') return pos
  const maxRight = Math.max(8, window.innerWidth - BADGE_W - 8)
  const maxTop = Math.max(48, window.innerHeight - BADGE_H - 8)
  return {
    right: Math.min(Math.max(8, pos.right), maxRight),
    top: Math.min(Math.max(48, pos.top), maxTop),
  }
}

/** 第 index 个浮标的默认位置：从基准位置往下错开，避免互相遮挡 */
export function stackedBadgePos(base: SurfaceBadgePos, index: number): SurfaceBadgePos {
  return clampBadgePos({ right: base.right, top: base.top + index * (BADGE_H + BADGE_GAP) })
}

/** 会话自然键：同插件同实例只保留一个会话 */
export function sessionKey(pluginId: string, instanceId: string): string {
  return `${pluginId}\u0000${instanceId}`
}

/** 授权记忆的宿主设置键：按插件隔离 */
const authKey = (pluginId: string) => `surface.auth.${pluginId}`

/** 读取某插件是否已被允许进入沉浸式页面 */
export async function readSurfaceAuth(pluginId: string): Promise<boolean> {
  try {
    const value = await bridge.call('settings.get', { key: authKey(pluginId) })
    return value === 'granted'
  } catch {
    // 读不到按未授权处理：宁可多问一次，不默认放行
    return false
  }
}

/** 写入授权记忆；false 表示撤销 */
export async function writeSurfaceAuth(pluginId: string, granted: boolean): Promise<void> {
  try {
    await bridge.call('settings.set', { key: authKey(pluginId), value: granted ? 'granted' : '' })
  } catch {
    // 写不进去时本次仍可按内存状态继续，不阻塞入口
  }
}

/** 采样宿主进程占用；失败静默，不打断用户 */
export async function sampleMb(): Promise<number | null> {
  try {
    const usage = await bridge.call('system.usage', undefined)
    return typeof usage?.appMb === 'number' ? usage.appMb : null
  } catch {
    return null
  }
}

/** trim 一次，返回它自报的回收量；失败静默 */
export async function trimOnce(): Promise<number | null> {
  try {
    const result = await bridge.call('system.trim', undefined)
    return typeof result?.freedMb === 'number' ? result.freedMb : null
  } catch {
    return null
  }
}

/**
 * 等两帧：第一帧让 React 提交卸载，第二帧让 WebView 完成文档移除。
 * 必须在这之后才 trim，否则量到的是还没释放的旧页面。
 */
export function afterUnmount(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  })
}

/**
 * 浮标位置只在本会话读一次：位置是全局偏好，每次进入都读一次会多一次桥调用，
 * 也会让浮标先跳到默认位置再回弹。读失败就保持默认，不重试。
 */
let badgeLoaded = false

export async function loadBadgeOnce(): Promise<SurfaceBadgePos | null> {
  if (badgeLoaded) return null
  badgeLoaded = true
  try {
    const raw = await bridge.call('settings.get', { key: BADGE_POS_KEY })
    if (typeof raw !== 'string' || !raw) return null
    const [right, top] = raw.split(',').map((part) => Number.parseFloat(part))
    if (!Number.isFinite(right) || !Number.isFinite(top)) return null
    return clampBadgePos({ right, top })
  } catch {
    return null
  }
}

/** 桥错误转可展示文案 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 通知宿主关闭/折叠指定会话；旧宿主没有参数时忽略 */
export async function hostCall(
  method: 'surface.container.close' | 'surface.container.minimize',
  target: { surfaceId?: string | null; sessionId?: string },
): Promise<void> {
  const params: { surfaceId?: string; sessionId?: string } = {}
  if (target.surfaceId) params.surfaceId = target.surfaceId
  if (target.sessionId) params.sessionId = target.sessionId
  try {
    await bridge.call(method, Object.keys(params).length > 0 ? params : undefined)
  } catch {
    // 老宿主没有该能力或会话已销毁：幂等忽略
  }
}
