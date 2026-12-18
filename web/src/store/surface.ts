import { create } from 'zustand'
import { bridge } from '../bridge'
import type {
  PluginWebPageDto,
  SurfaceSkinClearDto,
  SurfaceSkinSetDto,
} from '../bridge/types'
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
/** 前台的两种形态：大窗（主界面内嵌）与桌面小窗（独立窗口）。 */
export type SurfaceMode = 'large' | 'mini'

/**
 * 本次 surface 解析的皮肤门状态（M3）。
 *
 * - `idle`：尚未解析；
 * - `active`：原生注入已激活；
 * - `inactive`：无皮肤/未授权，但旧注册已确认清理，可以安全导航；
 * - `cleanup-pending`：旧注册尚未确认移除，不得创建 iframe；
 * - `blocked`：清理失败或声明了皮肤但宿主不支持，安全失败。
 */
export type SkinGate = 'idle' | 'active' | 'inactive' | 'cleanup-pending' | 'blocked'

/** 浮标位置：以视口右侧、顶部为基准，避免受侧栏宽度变化影响 */
export interface SurfaceBadgePos {
  right: number
  top: number
}

/** 沉浸页折叠 / 恢复的过渡动画（纯 CSS 动画，组件在 SurfaceMorph） */
export interface SurfaceMorphState {
  id: number
  /** collapse：页面吸进浮标；resume：从浮标展开回全屏 */
  kind: 'collapse' | 'resume'
  /** 原生容器最小化前抓的页面缩略图 data URL；缺省时用主题渐变替身卡 */
  image?: string | null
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
  /** 前台形态；折叠/关闭时保持上次值，重新打开默认 large */
  mode: SurfaceMode
  /** 小窗固定态（置顶、不可拖动、移出淡出） */
  pinned: boolean
  sessionId: string
  pluginId: string | null
  /** 入口卡带来的展示名与图标，供浮标与顶栏复用；缺失时按 pluginId 兜底 */
  pluginLabel: string | null
  pluginIcon: string | null
  /** 当前沉浸页所属账号实例；空串表示默认实例 */
  instanceId: string
  /**
   * 本次进入的站内位置（`launchRoute`）；空串表示首页。
   * 只用于 surface 解析，由插件自己拼进地址，宿主不记录历史。
   */
  route: string
  /** 本次 surface 解析的 resolutionId；无外部页面时为空 */
  resolutionId: string | null
  /** 皮肤门状态；未声明皮肤时也会走一次 set 检查导航门 */
  skinGate: SkinGate
  skinReason: string | null
  /**
   * 皮肤授权弹层（M5）：本次快照声明了皮肤且尚未授权时出现。
   * 只展示插件与具体 origin，不做任何注入；拒绝后页面照常但安全降级。
   */
  skinPrompt: { resolutionId: string; origin: string | null } | null
  /** 首次进入的前台门：true 时只渲染授权确认，不加载页面 */
  needsAuth: boolean
  /** 原生容器最小化时保留了皮肤/解析状态；恢复时据此决定是否保留皮肤门 */
  keptSkinOnCollapse: boolean
  metrics: SurfaceMetrics
  /** 折叠态浮标位置（右侧/顶部为基准），拖动时实时更新并夹进视口 */
  badgePos: SurfaceBadgePos
  /** 折叠态保留的页面缩略图 data URL：仅用于点浮标恢复时的反向展开动画 */
  collapsedFrame: string | null
  /** 进行中的折叠/恢复过渡；null 表示无过渡 */
  morph: SurfaceMorphState | null
  /** 顶栏入口卡点击：进入前台并记录基线，不 trim */
  enter: (
    pluginId: string,
    meta?: { label?: string; icon?: string; instanceId?: string; route?: string },
  ) => Promise<void>
  /** 用户在确认面板点「允许」：写记忆、采样基线、放行页面 */
  grant: () => Promise<void>
  /** 用户点「取消」：拒绝只作用于本次，不记忆 */
  deny: () => Promise<void>
  /** 折叠：卸载 iframe 完成后 trim + 采样；原生容器最小化时保留皮肤/解析状态与页面缩略图 */
  collapse: (options?: { keepSkin?: boolean; snapshot?: string }) => Promise<void>
  /** 恢复：先播「从浮标展开」的替身卡动画，动画结束由 finishResume 切回前台 */
  resume: () => Promise<void>
  /** 替身卡展开动画结束：真正切回前台（原生容器据此重新显示） */
  finishResume: () => void
  /** 清掉替身卡过渡状态（折叠动画结束 / 恢复后原生容器已接管） */
  finishMorph: () => void
  /** 拖动中更新位置（不落盘） */
  setBadgePos: (pos: SurfaceBadgePos) => void
  /** 拖动结束：把位置写进宿主设置 */
  rememberBadge: () => Promise<void>
  /** 解析结果就绪后激活皮肤注入（M3）；是否允许挂 iframe 由 skinGate 表达 */
  prepareSkin: (page: PluginWebPageDto | null) => Promise<void>
  /** 允许当前快照在该站点运行皮肤：写入逐字段授权后再激活（M5） */
  allowSkin: () => Promise<void>
  /** 拒绝本次皮肤授权：不写记录，页面照常，注入安全降级 */
  denySkin: () => Promise<void>
  /** 失效并清理本次皮肤的注册；不阻塞调用方 */
  releaseSkin: () => Promise<void>
  /** 长按浮标：停止后台任务后关闭；P2 接媒体后先停播放再走这里 */
  stop: () => Promise<void>
  /** 关闭：释放 iframe、trim、采样落回 */
  close: () => Promise<void>
  /** 切换大窗/小窗；只改形态，不动会话 */
  setMode: (mode: SurfaceMode) => void
  /** 切换小窗固定；关闭与折叠时复位 */
  setPinned: (pinned: boolean) => void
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

/** 异步动作的操作序号。折叠/关闭过程中的采样是异步的，
 * 若用户中途又点了进入或关闭，旧结果不能覆盖新状态。
 */
let operation = 0

/** 替身卡过渡的递增 id：同一方向连续触发也能重新播放 CSS 动画 */
let morphSequence = 0

/** 桥错误转可展示文案 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 读取当前快照是否已有皮肤授权。
 *
 * 返回 `null` 表示宿主没有这个能力（老宿主）：此时不阻止流程，
 * 交给 `surface.skin.set` 返回安全的 inactive，避免前端自行放行。
 */
async function readSkinGranted(
  pluginId: string,
  resolutionId: string,
): Promise<boolean | null> {
  try {
    const status = await bridge.call('surface.skin.auth.status', { pluginId, resolutionId })
    return Boolean(status.granted)
  } catch {
    return null
  }
}

/** 本次快照对应的 store 写入接口（供抽出的激活流程复用） */
interface SkinContext {
  get: () => SurfaceStore
  set: (partial: Partial<SurfaceStore>) => void
}

/** 调用原生 set，并按返回状态更新皮肤门；清理失败时保持 blocked。 */
async function applySkin(
  { get, set }: SkinContext,
  ticket: number,
  resolutionId: string,
  hasSkin: boolean,
): Promise<void> {
  let result: SurfaceSkinSetDto
  try {
    result = await bridge.call('surface.skin.set', { resolutionId })
  } catch (error) {
    if (ticket !== operation) return
    // 老宿主/未接入该能力的端：声明了皮肤也不能阻断页面——宿主没有注入能力，
    // 也就不可能存在需要清理的旧注册；按普通页面安全打开。
    if (hasSkin && messageOf(error).startsWith('METHOD_NOT_FOUND')) {
      set({
        resolutionId: null,
        skinGate: 'inactive',
        skinReason: '当前宿主不支持皮肤注入，已按普通页面打开',
      })
      return
    }
    // 其余失败无法确认清理：没有皮肤声明时直接导航；声明了皮肤则安全失败
    set({
      resolutionId: null,
      skinGate: hasSkin ? 'blocked' : 'inactive',
      skinReason: hasSkin ? messageOf(error) : null,
    })
    return
  }
  if (ticket !== operation) {
    // 本次进入流程已作废：注册不能留给下一次
    void bridge.call('surface.skin.clear', { resolutionId }).catch(() => {})
    return
  }
  if (result.state === 'cleanup-pending') {
    set({ resolutionId, skinGate: 'cleanup-pending', skinReason: result.reason ?? null })
    try {
      const clear: SurfaceSkinClearDto = await bridge.call('surface.skin.clear', { resolutionId })
      if (ticket !== operation) return
      set(
        clear.safeToNavigate
          ? { skinGate: 'inactive', skinReason: result.reason ?? null }
          : { skinGate: 'blocked', skinReason: clear.reason ?? '皮肤清理未确认' },
      )
    } catch (error) {
      if (ticket !== operation) return
      set({ skinGate: 'blocked', skinReason: messageOf(error) })
    }
    return
  }
  const gate: SkinGate =
    result.state === 'active' ? 'active' : result.safeToNavigate ? 'inactive' : 'blocked'
  set({ resolutionId, skinGate: gate, skinReason: result.reason ?? null })
  // 只有本次进入仍然有效时才保留结果；旧的 pending 提示一并清掉
  if (get().skinPrompt) set({ skinPrompt: null })
}

export const useSurface = create<SurfaceStore>((set, get) => ({
  phase: 'closed',
  mode: 'large',
  pinned: false,
  sessionId: '',
  pluginId: null,
  pluginLabel: null,
  pluginIcon: null,
  instanceId: '',
  route: '',
  resolutionId: null,
  skinGate: 'idle',
  skinReason: null,
  skinPrompt: null,
  needsAuth: false,
  keptSkinOnCollapse: false,
  metrics: EMPTY_METRICS,
  badgePos: DEFAULT_BADGE_POS,
  collapsedFrame: null,
  morph: null,

  async enter(pluginId, meta) {
    if (!pluginId) return
    const ticket = ++operation
    // 抢占（P2 策略 A）：必须同步发生，不能等授权读写和内存采样——
    // 那两步都是 await，晚一步就会出现「画面已经切到 B、A 还在响」的空窗。
    // 被暂停的会话记住位置，回到原插件时由 restoreMedia 续播。
    if (get().resolutionId) {
      // 关闭后两帧内重开时 pluginId 已清空，旧注册仍需释放。
      void get().releaseSkin()
    }
    suspendMediaOwner(pluginId)
    // 授权与浮标位置并行读，避免进入路径上串行等待两次桥调用
    const [granted, savedPos] = await Promise.all([readSurfaceAuth(pluginId), loadBadgeOnce()])
    if (ticket !== operation) return
    if (savedPos) set({ badgePos: savedPos })
    if (!granted) {
      // 首次进入：先停在确认面板，不采样、不加载，避免白占内存
      set({
        phase: 'foreground',
        sessionId: String(ticket),
        pluginId,
        pluginLabel: meta?.label ?? null,
        pluginIcon: meta?.icon ?? null,
        instanceId: meta?.instanceId ?? '',
        route: meta?.route ?? '',
        resolutionId: null,
        skinGate: 'idle',
        skinReason: null,
        skinPrompt: null,
        needsAuth: true,
        metrics: EMPTY_METRICS,
        collapsedFrame: null,
        morph: null,
      })
      return
    }
    // 基线在进入前采样；故意不 trim，页面马上要分配内存
    const baselineMb = await sampleMb()
    if (ticket !== operation) return
    set({
      phase: 'foreground',
      sessionId: String(ticket),
      pluginId,
      pluginLabel: meta?.label ?? null,
      pluginIcon: meta?.icon ?? null,
      instanceId: meta?.instanceId ?? '',
      route: meta?.route ?? '',
      resolutionId: null,
      skinGate: 'idle',
      skinReason: null,
      skinPrompt: null,
      needsAuth: false,
      metrics: { ...EMPTY_METRICS, baselineMb },
      collapsedFrame: null,
      morph: null,
    })
    // 回到这个插件：被抢占时暂停过的会话接着播，用户自己暂停过的保持暂停
    void restoreMedia(pluginId).catch(() => {})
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

  async collapse(options) {
    if (get().phase !== 'foreground' || get().needsAuth) return
    const ticket = ++operation
    const snapshot = options?.snapshot?.trim() || null
    // 先切状态让 SurfaceHost 卸载 iframe，再等卸载完成；
    // 同时挂起过渡动画，把整页「吸进浮标」（动画完成由 SurfaceMorph 收尾）。
    // 原生容器最小化会带回真实页面缩略图；没有时用主题替身卡。
    set({
      phase: 'collapsed',
      skinPrompt: null,
      pinned: false,
      collapsedFrame: snapshot,
      morph: { id: ++morphSequence, kind: 'collapse', image: snapshot },
    })
    const resolutionId = get().resolutionId
    const keepSkin = options?.keepSkin === true
    set({ keptSkinOnCollapse: keepSkin })
    await afterUnmount()
    // iframe 已卸载，再请求移除未来注册；不阻塞折叠后的内存采样。
    // 原生容器最小化时页面仍在后台存活，保留皮肤与解析状态以便立即恢复。
    if (ticket !== operation) return
    if (!keepSkin && resolutionId === get().resolutionId) void get().releaseSkin()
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
    // 恢复动画进行中：重复点击不重启动画
    if (get().morph?.kind === 'resume') return
    // 开始恢复就推进会话编号：让折叠/关闭延迟两帧期间的旧操作作废
    operation += 1
    const keepSkin = get().keptSkinOnCollapse
    if (!keepSkin) void get().releaseSkin()
    // 只先挂起「从浮标展开」的过渡动画；动画结束再由 finishResume 切回前台，
    // 避免原生容器瞬间盖上来把展开动画挡住
    set({
      sessionId: String(operation),
      morph: { id: ++morphSequence, kind: 'resume', image: get().collapsedFrame },
    })
  },

  finishResume() {
    if (get().phase !== 'collapsed') return
    const keepSkin = get().keptSkinOnCollapse
    // 原生容器最小化时保留的页面解析与皮肤门，恢复时可立即回到前台，不经过占位页；
    // iframe 折叠/关闭流程仍按原语义重置皮肤门，交给后续解析重新建立。
    set(keepSkin
      ? {
          phase: 'foreground',
          sessionId: String(operation),
          keptSkinOnCollapse: false,
          collapsedFrame: null,
        }
      : {
          phase: 'foreground',
          sessionId: String(operation),
          skinGate: 'idle',
          keptSkinOnCollapse: false,
          collapsedFrame: null,
        })
  },

  finishMorph() {
    if (get().morph) set({ morph: null })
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

  async prepareSkin(page) {
    const pluginId = get().pluginId
    if (!pluginId) return
    const ticket = operation
    // 每次进入都从干净的门状态开始，旧弹层不能串到新流程
    if (get().skinPrompt) set({ skinPrompt: null })
    const resolutionId = page?.resolutionId ?? null
    if (!resolutionId) {
      // 包内页面/无外部地址：不产生快照，也就没有可注入的皮肤。
      set({
        resolutionId: null,
        skinGate: page?.skin ? 'blocked' : 'inactive',
        skinReason: page?.skin ? '缺少页面解析快照' : null,
      })
      return
    }
    const hasSkin = Boolean(page?.skin)
    if (hasSkin) {
      // 授权绑定具体站点：未授权时先弹层，用户确认后再写入并注入。
      const granted = await readSkinGranted(pluginId, resolutionId)
      if (ticket !== operation) {
        void bridge.call('surface.skin.clear', { resolutionId }).catch(() => {})
        return
      }
      if (granted === false) {
        set({
          resolutionId,
          skinGate: 'idle',
          skinReason: null,
          skinPrompt: { resolutionId, origin: page?.origin ?? null },
        })
        return
      }
    }
    await applySkin({ get, set }, ticket, resolutionId, hasSkin)
  },

  async allowSkin() {
    const prompt = get().skinPrompt
    if (!prompt) return
    const ticket = operation
    try {
      await bridge.call('surface.skin.auth.grant', { resolutionId: prompt.resolutionId })
    } catch {
      // 写不进授权时按拒绝处理：set 会返回安全的 inactive，页面照常
    }
    if (ticket !== operation) return
    set({ skinPrompt: null })
    await applySkin({ get, set }, ticket, prompt.resolutionId, true)
  },

  async denySkin() {
    const prompt = get().skinPrompt
    if (!prompt) return
    const ticket = operation
    set({ skinPrompt: null })
    // 拒绝不写记录：仍然走一次 set，由原生确认旧注册已清理后安全放行
    await applySkin({ get, set }, ticket, prompt.resolutionId, true)
  },

  async releaseSkin() {
    const resolutionId = get().resolutionId
    if (!resolutionId) return
    // 先让 UI 认为门已关闭，再异步请求原生移除
    set({ resolutionId: null, skinGate: 'idle', skinReason: null, skinPrompt: null })
    try {
      await bridge.call('surface.skin.clear', { resolutionId })
    } catch {
      // 移除失败不能复活注册：下次启动的自检会再清一次
    }
  },

  async stop() {
    // 长按浮标 / 停止按钮：先停播放再关闭，与 close 里的停止是同一件事
    await get().close()
  },

  setMode(mode) {
    if (get().mode === mode) return
    // 形态切换只影响布局；固定态只在小窗有效。
    set({ mode, pinned: mode === 'mini' ? get().pinned : false })
  },

  setPinned(pinned) {
    if (get().mode !== 'mini') return
    set({ pinned })
  },

  async close() {
    if (get().phase === 'closed') return
    const ticket = ++operation
    // 停止后释放（P2）：先停掉这个插件的播放并丢掉会话快照，再卸页面。
    // 放在 set 之前是同步的，避免关闭动画期间还有声音在响。
    const playing = get().pluginId
    if (playing) stopMedia(playing)
    set({
      phase: 'closed',
      mode: 'large',
      pinned: false,
      morph: null,
      collapsedFrame: null,
      sessionId: '',
      pluginId: null,
      pluginLabel: null,
      pluginIcon: null,
      instanceId: '',
      route: '',
      skinPrompt: null,
      needsAuth: false,
      keptSkinOnCollapse: false,
    })
    await afterUnmount()
    // iframe 已卸载后再失效注册；不等待其完成，用户不必等清理 Promise
    if (ticket !== operation) return
    void get().releaseSkin()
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
