import { create } from 'zustand'
import { bridge } from '../bridge'
import {
  restore as restoreMedia,
  stop as stopMedia,
  suspendOwner as suspendMediaOwner,
} from '../media/player'

/**
 * 沉浸式 Surface 的三态与内存度量（P0，桌面先行）。
 *
 * 状态机（沿用任务基线第 5 节）：
 * - `closed → foreground`：采样进入前基线 P0，**不 trim**（此时页面正在分配内存）
 * - `foreground → collapsed`：卸载 iframe **完成后**再 trim + 采样 P1，差值记入度量
 * - `collapsed → foreground`：重建 iframe，不 trim
 * - `任意 → closed`：释放运行时、trim、采样落回
 *
 * trim 只是工作集/Java 堆的收尾巩固。真正省内存的是卸载 iframe；
 * `system.trim` 在 Android 上不回收 WebView native 内存，不得当作内存目标手段。
 *
 * 授权（对应计划 3.3）：`requires` 只做兼容门禁，用户授权由调用侧承担。
 * 首次进入先弹确认、按插件记忆到宿主设置，详情页可撤销。
 */
export type SurfacePhase = 'closed' | 'foreground' | 'collapsed'

/** 浮标位置：以视口右侧、顶部为基准，避免受侧栏宽度变化影响 */
export interface SurfaceBadgePos {
  right: number
  top: number
}

/** 浮标尺寸（估算值，用于把位置夹在视口内；CSS 上按此上限约束） */
const BADGE_W = 196
const BADGE_H = 46

/** 默认位置：右侧留一格间距，纵向避开顶栏 */
const DEFAULT_BADGE_POS: SurfaceBadgePos = { right: 18, top: 96 }

/** 浮标位置的宿主设置键；全局唯一，所有插件共用一个浮标 */
const BADGE_POS_KEY = 'surface.badge.pos'

/** 把位置夹进视口：留出边距，且不压住顶栏 */
export function clampBadgePos(pos: SurfaceBadgePos): SurfaceBadgePos {
  const maxRight = Math.max(8, window.innerWidth - BADGE_W - 8)
  const maxTop = Math.max(48, window.innerHeight - BADGE_H - 8)
  return {
    right: Math.min(Math.max(8, pos.right), maxRight),
    top: Math.min(Math.max(48, pos.top), maxTop),
  }
}

export interface SurfaceMetrics {
  /** 进入前基线（MB） */
  baselineMb: number | null
  /** 折叠、卸载并 trim 后的读数（MB） */
  afterCollapseMb: number | null
  /** baseline − afterCollapse，正数表示回收 */
  savedMb: number | null
  /** 折叠后这次 trim 自报的回收量（MB），仅作参考 */
  trimFreedMb: number | null
  /** 关闭后的补充读数，用于确认落回基线 */
  note: string | null
}

interface SurfaceStore {
  phase: SurfacePhase
  pluginId: string | null
  /** 入口卡带来的展示名与图标，供浮标与顶栏复用；缺失时按 pluginId 兜底 */
  pluginLabel: string | null
  pluginIcon: string | null
  /** 首次进入的前台门：true 时只渲染授权确认，不加载页面 */
  needsAuth: boolean
  metrics: SurfaceMetrics
  /** 折叠态浮标位置（右侧/顶部为基准），拖动时实时更新并夹进视口 */
  badgePos: SurfaceBadgePos
  /** 顶栏入口卡点击：进入前台并记录基线，不 trim */
  enter: (pluginId: string, meta?: { label?: string; icon?: string }) => Promise<void>
  /** 用户在确认面板点「允许」：写记忆、采样基线、放行页面 */
  grant: () => Promise<void>
  /** 用户点「取消」：拒绝只作用于本次，不记忆 */
  deny: () => Promise<void>
  /** 折叠：卸载 iframe 完成后 trim + 采样 */
  collapse: () => Promise<void>
  /** 恢复：重建 iframe，不 trim */
  resume: () => Promise<void>
  /** 拖动中更新位置（不落盘） */
  setBadgePos: (pos: SurfaceBadgePos) => void
  /** 拖动结束：把位置写进宿主设置 */
  rememberBadge: () => Promise<void>
  /** 长按浮标：停止后台任务后关闭；P2 接媒体后先停播放再走这里 */
  stop: () => Promise<void>
  /** 关闭：释放 iframe、trim、采样落回 */
  close: () => Promise<void>
}

const EMPTY_METRICS: SurfaceMetrics = {
  baselineMb: null,
  afterCollapseMb: null,
  savedMb: null,
  trimFreedMb: null,
  note: null,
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
async function sampleMb(): Promise<number | null> {
  try {
    const usage = await bridge.call('system.usage', undefined)
    return typeof usage?.appMb === 'number' ? usage.appMb : null
  } catch {
    return null
  }
}

/** trim 一次，返回它自报的回收量；失败静默 */
async function trimOnce(): Promise<number | null> {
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
function afterUnmount(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  })
}

/**
 * 浮标位置只在本会话读一次：位置是全局偏好，每次进入都读一次会多一次桥调用，
 * 也会让浮标先跳到默认位置再回弹。读失败就保持默认，不重试。
 */
let badgeLoaded = false

async function loadBadgeOnce(): Promise<SurfaceBadgePos | null> {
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

/**
 * 异步动作的操作序号。折叠/关闭过程中的采样是异步的，
 * 若用户中途又点了进入或关闭，旧结果不能覆盖新状态。
 */
let operation = 0

export const useSurface = create<SurfaceStore>((set, get) => ({
  phase: 'closed',
  pluginId: null,
  pluginLabel: null,
  pluginIcon: null,
  needsAuth: false,
  metrics: EMPTY_METRICS,
  badgePos: DEFAULT_BADGE_POS,

  async enter(pluginId, meta) {
    if (!pluginId) return
    const ticket = ++operation
    // 抢占（P2 策略 A）：必须同步发生，不能等授权读写和内存采样——
    // 那两步都是 await，晚一步就会出现「画面已经切到 B、A 还在响」的空窗。
    // 被暂停的会话记住位置，回到原插件时由 restoreMedia 续播。
    const previous = get().pluginId
    if (previous && previous !== pluginId) suspendMediaOwner(pluginId)
    // 授权与浮标位置并行读，避免进入路径上串行等待两次桥调用
    const [granted, savedPos] = await Promise.all([readSurfaceAuth(pluginId), loadBadgeOnce()])
    if (ticket !== operation) return
    if (savedPos) set({ badgePos: savedPos })
    if (!granted) {
      // 首次进入：先停在确认面板，不采样、不加载，避免白占内存
      set({
        phase: 'foreground',
        pluginId,
        pluginLabel: meta?.label ?? null,
        pluginIcon: meta?.icon ?? null,
        needsAuth: true,
        metrics: EMPTY_METRICS,
      })
      return
    }
    // 基线在进入前采样；故意不 trim，页面马上要分配内存
    const baselineMb = await sampleMb()
    if (ticket !== operation) return
    set({
      phase: 'foreground',
      pluginId,
      pluginLabel: meta?.label ?? null,
      pluginIcon: meta?.icon ?? null,
      needsAuth: false,
      metrics: { ...EMPTY_METRICS, baselineMb },
    })
    // 回到这个插件：被抢占时暂停过的会话接着播，用户自己暂停过的保持暂停
    void restoreMedia(pluginId)
  },

  async grant() {
    const pluginId = get().pluginId
    if (!pluginId || !get().needsAuth) return
    const ticket = ++operation
    await writeSurfaceAuth(pluginId, true)
    // 允许后才采样基线：此刻页面尚未加载，读数才是真正的「进入前」
    const baselineMb = await sampleMb()
    if (ticket !== operation) return
    set({ needsAuth: false, metrics: { ...EMPTY_METRICS, baselineMb } })
  },

  async deny() {
    // 拒绝不写入记忆：下次点击仍会询问，避免一次误点变成永久拒绝
    await get().close()
  },

  async collapse() {
    if (get().phase !== 'foreground' || get().needsAuth) return
    const ticket = ++operation
    // 先切状态让 SurfaceHost 卸载 iframe，再等卸载完成
    set({ phase: 'collapsed' })
    await afterUnmount()
    if (ticket !== operation) return
    const trimFreedMb = await trimOnce()
    const afterCollapseMb = await sampleMb()
    if (ticket !== operation) return
    const baselineMb = get().metrics.baselineMb
    set((state) => ({
      metrics: {
        ...state.metrics,
        afterCollapseMb,
        savedMb:
          baselineMb != null && afterCollapseMb != null
            ? Math.round((baselineMb - afterCollapseMb) * 10) / 10
            : null,
        trimFreedMb,
      },
    }))
  },

  async resume() {
    if (get().phase !== 'collapsed') return
    operation += 1
    // 重建 iframe，不 trim：页面马上又会分配内存
    set({ phase: 'foreground' })
  },

  setBadgePos(pos) {
    set({ badgePos: clampBadgePos(pos) })
  },

  async rememberBadge() {
    const { right, top } = get().badgePos
    try {
      await bridge.call('settings.set', {
        key: BADGE_POS_KEY,
        value: `${Math.round(right)},${Math.round(top)}`,
      })
    } catch {
      // 位置存不下只影响下次落点，不打断当前操作
    }
  },

  async stop() {
    // 长按浮标 / 停止按钮：先停播放再关闭，与 close 里的停止是同一件事
    await get().close()
  },

  async close() {
    if (get().phase === 'closed') return
    const ticket = ++operation
    // 停止后释放（P2）：先停掉这个插件的播放并丢掉会话快照，再卸页面。
    // 放在 set 之前是同步的，避免关闭动画期间还有声音在响。
    const playing = get().pluginId
    if (playing) stopMedia(playing)
    set({ phase: 'closed', pluginId: null, pluginLabel: null, pluginIcon: null, needsAuth: false })
    await afterUnmount()
    if (ticket !== operation) return
    await trimOnce()
    const afterClose = await sampleMb()
    if (ticket !== operation) return
    set((state) => ({
      metrics: {
        ...state.metrics,
        note: afterClose != null ? `关闭后 ${afterClose} MB` : null,
      },
    }))
  },
}))
