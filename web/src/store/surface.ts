import { create } from 'zustand'
import { bridge } from '../bridge'
import {
  restore as restoreMedia,
  stop as stopMedia,
  suspendOwner as suspendMediaOwner,
} from '../media/player'
import {
  DEFAULT_BADGE_POS,
  EMPTY_METRICS,
  afterUnmount,
  clampBadgePos,
  hostCall,
  loadBadgeOnce,
  readSurfaceAuth,
  sampleMb,
  sessionKey,
  stackedBadgePos,
  trimOnce,
  writeSurfaceAuth,
} from './surfaceRuntime'
import { applySkinGate, readSkinGranted } from './surfaceSkin'
import type { CollapsedSurface, SurfaceStore } from './surfaceTypes'

export type {
  CollapsedSurface,
  SkinGate,
  SurfaceBadgePos,
  SurfaceMetrics,
  SurfaceMorphState,
  SurfaceMode,
  SurfacePhase,
  SurfaceStore,
} from './surfaceTypes'
export { clampBadgePos, readSurfaceAuth, writeSurfaceAuth } from './surfaceRuntime'

/**
 * 沉浸式 Surface 多会话 store 的状态机与动作。
 *
 * 类型定义见 `surfaceTypes.ts`，无状态辅助与浮标/授权/度量工具见 `surfaceRuntime.ts`，
 * 皮肤门流程见 `surfaceSkin.ts`；本文件只保留会话迁移、折叠保活与宿主协作编排。
 */

/** 异步动作的操作序号。折叠/关闭过程中的采样是异步的，
 * 若用户中途又点了进入或关闭，旧结果不能覆盖新状态。
 */
let operation = 0

/** 替身卡过渡的递增 id：同一方向连续触发也能重新播放 CSS 动画 */
let morphSequence = 0

/** 同一自然键的进入请求合并：快速连点只产生一次状态迁移 */
const enterInflight = new Map<string, Promise<void>>()

/** 把当前前台快照成一条折叠会话（不修改 store） */
function snapshotOf(
  state: SurfaceStore,
  overrides: Partial<CollapsedSurface> = {},
): CollapsedSurface | null {
  if (!state.pluginId) return null
  return {
    sessionId: state.sessionId,
    surfaceId: state.surfaceId,
    pluginId: state.pluginId,
    pluginLabel: state.pluginLabel,
    pluginIcon: state.pluginIcon,
    instanceId: state.instanceId,
    route: state.route,
    resolutionId: state.resolutionId,
    skinGate: state.skinGate,
    skinReason: state.skinReason,
    keptSkinOnCollapse: state.keptSkinOnCollapse,
    metrics: state.metrics,
    collapsedFrame: state.collapsedFrame,
    badgePos: stackedBadgePos(state.badgePos, state.collapsed.length),
    ...overrides,
  }
}

/** 皮肤门写入结果适配到 store 状态（清掉旧授权弹层） */
function applyStoreSkin(
  get: () => SurfaceStore,
  set: (partial: Partial<SurfaceStore>) => void,
  ticket: number,
  resolutionId: string,
  hasSkin: boolean,
): Promise<void> {
  return applySkinGate({
    ticket,
    currentTicket: () => operation,
    resolutionId,
    hasSkin,
    onResult: (patch) => {
      const { clearPrompt, ...rest } = patch
      if (clearPrompt && get().skinPrompt) set({ ...rest, skinPrompt: null })
      else set(rest)
    },
  })
}

export const useSurface = create<SurfaceStore>((set, get) => ({
  phase: 'closed',
  mode: 'large',
  pinned: false,
  sessionId: '',
  surfaceId: null,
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
  collapsed: [],

  enter(pluginId, meta) {
    if (!pluginId) return Promise.resolve()
    const instanceId = meta?.instanceId ?? ''
    const key = sessionKey(pluginId, instanceId)
    const running = enterInflight.get(key)
    if (running) return running
    const holder: { task?: Promise<void> } = {}
    const task = (async () => {
      try {
      const ticket = ++operation
      // 抢占（P2 策略 A）：同步暂停其他会话的媒体，避免 B 进入后 A 还在响
      suspendMediaOwner(pluginId)
      // 授权与浮标位置并行读，避免进入路径上串行等待两次桥调用
      const [granted, savedPos] = await Promise.all([readSurfaceAuth(pluginId), loadBadgeOnce()])
      if (ticket !== operation) return
      const before = get()
      if (savedPos) set({ badgePos: savedPos })
      // 同自然键已经在折叠列表里：直接恢复该会话，不重新创建
      const existing = before.collapsed.find((item) => sessionKey(item.pluginId, item.instanceId) === key)
      if (existing) {
        await get().resume({ sessionId: existing.sessionId })
        return
      }
      // 其他插件/实例正在前台：先折叠保活（宿主多开时页面仍存活，事件会补缩略图）
      let collapsed = before.collapsed
      if (before.phase === 'foreground' && before.pluginId) {
        if (sessionKey(before.pluginId, before.instanceId) !== key) {
          const demoted = snapshotOf(before, { keptSkinOnCollapse: true })
          if (demoted) collapsed = [...collapsed, demoted]
        }
      }
      // 同键重进：复用宿主已分配的 surfaceId（宿主按自然键复用同一会话）
      const reusableSurfaceId =
        before.phase === 'foreground' &&
        before.pluginId === pluginId &&
        before.instanceId === instanceId
          ? before.surfaceId
          : null
      // 基线在进入前采样；故意不 trim，页面马上要分配内存
      const baselineMb = granted ? await sampleMb() : null
      if (ticket !== operation) return
      if (!granted) {
        // 首次进入：先停在确认面板，不采样、不加载，避免白占内存
        set({
          phase: 'foreground',
          sessionId: String(ticket),
          surfaceId: reusableSurfaceId,
          pluginId,
          pluginLabel: meta?.label ?? null,
          pluginIcon: meta?.icon ?? null,
          instanceId,
          route: meta?.route ?? '',
          resolutionId: null,
          skinGate: 'idle',
          skinReason: null,
          skinPrompt: null,
          needsAuth: true,
          keptSkinOnCollapse: false,
          metrics: EMPTY_METRICS,
          collapsedFrame: null,
          morph: null,
          collapsed,
        })
        return
      }
      set({
        phase: 'foreground',
        sessionId: String(ticket),
        surfaceId: reusableSurfaceId,
        pluginId,
        pluginLabel: meta?.label ?? null,
        pluginIcon: meta?.icon ?? null,
        instanceId,
        route: meta?.route ?? '',
        resolutionId: null,
        skinGate: 'idle',
        skinReason: null,
        skinPrompt: null,
        needsAuth: false,
        keptSkinOnCollapse: false,
        metrics: { ...EMPTY_METRICS, baselineMb },
        collapsedFrame: null,
        morph: null,
        collapsed,
      })
      // 回到这个插件：被抢占时暂停过的会话接着播，用户自己暂停过的保持暂停
      void restoreMedia(pluginId).catch(() => {})
      } finally {
        if (enterInflight.get(key) === holder.task) enterInflight.delete(key)
      }
    })()
    holder.task = task
    enterInflight.set(key, task)
    return task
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
    const state = get()
    if (state.phase !== 'foreground' || state.needsAuth) return
    const ticket = ++operation
    const snapshot = options?.snapshot?.trim() || null
    const keepSkin = options?.keepSkin === true
    const entry = snapshotOf(state, {
      keptSkinOnCollapse: keepSkin,
      collapsedFrame: snapshot,
    })
    if (!entry) return
    const resolutionId = state.resolutionId
    set({
      phase: 'closed',
      mode: 'large',
      pinned: false,
      morph: {
        id: ++morphSequence,
        kind: 'collapse',
        image: snapshot,
        surfaceId: entry.surfaceId,
        pluginId: entry.pluginId,
        pluginLabel: entry.pluginLabel,
        pluginIcon: entry.pluginIcon,
        badgePos: entry.badgePos,
      },
      collapsed: [...state.collapsed, entry],
      sessionId: '',
      surfaceId: null,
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
      collapsedFrame: null,
      metrics: EMPTY_METRICS,
    })
    await afterUnmount()
    if (ticket !== operation) return
    if (!keepSkin && resolutionId) void bridge.call('surface.skin.clear', { resolutionId }).catch(() => {})
    const trimFreedMb = await trimOnce()
    const afterCollapseMb = await sampleMb()
    if (ticket !== operation) return
    set((current) => ({
      collapsed: current.collapsed.map((item) =>
        item.sessionId === entry.sessionId
          ? {
              ...item,
              metrics: {
                ...item.metrics,
                afterCollapseMb,
                savedMb:
                  item.metrics.baselineMb != null && afterCollapseMb != null
                    ? Math.round((item.metrics.baselineMb - afterCollapseMb) * 10) / 10
                    : null,
                trimFreedMb,
              },
            }
          : item,
      ),
    }))
  },

  async resume(target) {
    const state = get()
    const entry =
      (target?.sessionId && state.collapsed.find((item) => item.sessionId === target.sessionId)) ||
      (target?.surfaceId && state.collapsed.find((item) => item.surfaceId === target.surfaceId)) ||
      (!target && state.collapsed[state.collapsed.length - 1]) ||
      null
    if (!entry) return
    // 恢复动画进行中：重复点击不重启动画
    if (state.morph?.kind === 'resume' && state.morph.surfaceId === entry.surfaceId) return
    // 恢复前若另有前台（异常入口），先折叠回去，避免丢失
    let collapsed = state.collapsed.filter((item) => item.sessionId !== entry.sessionId)
    if (state.phase === 'foreground' && state.pluginId && state.sessionId !== entry.sessionId) {
      const demoted = snapshotOf(state, { keptSkinOnCollapse: true })
      if (demoted) collapsed = [...collapsed, demoted]
    }
    // 开始恢复就推进会话编号：让折叠/关闭延迟两帧期间的旧操作作废
    const ticket = ++operation
    const keepSkin = entry.keptSkinOnCollapse
    if (!keepSkin && entry.resolutionId) {
      // 旧 iframe 折叠会卸载页面，恢复前清理旧皮肤注册
      void bridge.call('surface.skin.clear', { resolutionId: entry.resolutionId }).catch(() => {})
    }
    set({
      collapsed,
      phase: 'collapsed',
      sessionId: String(ticket),
      surfaceId: entry.surfaceId,
      pluginId: entry.pluginId,
      pluginLabel: entry.pluginLabel,
      pluginIcon: entry.pluginIcon,
      instanceId: entry.instanceId,
      route: entry.route,
      resolutionId: keepSkin ? entry.resolutionId : null,
      skinGate: keepSkin ? entry.skinGate : 'idle',
      skinReason: entry.skinReason,
      skinPrompt: null,
      needsAuth: false,
      keptSkinOnCollapse: keepSkin,
      metrics: entry.metrics,
      badgePos: entry.badgePos,
      collapsedFrame: entry.collapsedFrame,
      morph: {
        id: ++morphSequence,
        kind: 'resume',
        image: entry.collapsedFrame,
        surfaceId: entry.surfaceId,
        pluginId: entry.pluginId,
        pluginLabel: entry.pluginLabel,
        pluginIcon: entry.pluginIcon,
        badgePos: entry.badgePos,
      },
    })
  },

  finishResume() {
    if (get().phase !== 'collapsed') return
    const keepSkin = get().keptSkinOnCollapse
    // 原生容器最小化时保留的页面解析与皮肤门，恢复时可立即回到前台，不经过占位页；
    // iframe 折叠/关闭流程仍按原语义重置皮肤门，交给后续解析重新建立。
    set(
      keepSkin
        ? {
            phase: 'foreground',
            keptSkinOnCollapse: false,
            collapsedFrame: null,
          }
        : {
            phase: 'foreground',
            skinGate: 'idle',
            keptSkinOnCollapse: false,
            collapsedFrame: null,
          },
    )
  },

  finishMorph() {
    if (get().morph) set({ morph: null })
  },

  bindSurfaceId(surfaceId) {
    if (get().phase !== 'foreground') return
    if (get().surfaceId === surfaceId) return
    set({ surfaceId })
  },

  setBadgePos(pos) {
    set({ badgePos: clampBadgePos(pos) })
  },

  async rememberBadge() {
    const { right, top } = get().badgePos
    try {
      await bridge.call('settings.set', {
        key: 'surface.badge.pos',
        value: `${Math.round(right)},${Math.round(top)}`,
      })
    } catch {
      // 位置存不下只影响下次落点，不打断当前操作
    }
  },

  setCollapsedBadgePos(sessionId, pos) {
    set((state) => ({
      collapsed: state.collapsed.map((item) =>
        item.sessionId === sessionId ? { ...item, badgePos: clampBadgePos(pos) } : item,
      ),
    }))
  },

  async rememberCollapsedBadge(sessionId) {
    const item = get().collapsed.find((entry) => entry.sessionId === sessionId)
    if (!item) return
    set({ badgePos: item.badgePos })
    try {
      await bridge.call('settings.set', {
        key: 'surface.badge.pos',
        value: `${Math.round(item.badgePos.right)},${Math.round(item.badgePos.top)}`,
      })
    } catch {
      // 位置存不下只影响下次落点，不打断当前操作
    }
  },

  updateCollapsedFrame(snapshot, target) {
    if (!snapshot) return
    set((state) => ({
      collapsed: state.collapsed.map((item) => {
        const matched =
          (target?.sessionId && item.sessionId === target.sessionId) ||
          (target?.surfaceId && item.surfaceId === target.surfaceId)
        return matched ? { ...item, collapsedFrame: snapshot } : item
      }),
    }))
  },

  dropCollapsed(target) {
    set((state) => ({
      collapsed: state.collapsed.filter((item) => {
        const matched =
          (target?.sessionId && item.sessionId === target.sessionId) ||
          (target?.surfaceId && item.surfaceId === target.surfaceId)
        return !matched
      }),
    }))
  },

  async closeCollapsed(sessionId) {
    const entry = get().collapsed.find((item) => item.sessionId === sessionId)
    if (!entry) return
    set((state) => ({
      collapsed: state.collapsed.filter((item) => item.sessionId !== sessionId),
    }))
    stopMedia(entry.pluginId)
    void hostCall('surface.container.close', {
      surfaceId: entry.surfaceId,
      sessionId: entry.sessionId,
    }).catch(() => {})
    if (entry.resolutionId) {
      void bridge.call('surface.skin.clear', { resolutionId: entry.resolutionId }).catch(() => {})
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
    await applyStoreSkin(get, set, ticket, resolutionId, hasSkin)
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
    await applyStoreSkin(get, set, ticket, prompt.resolutionId, true)
  },

  async denySkin() {
    const prompt = get().skinPrompt
    if (!prompt) return
    const ticket = operation
    set({ skinPrompt: null })
    // 拒绝不写记录：仍然走一次 set，由原生确认旧注册已清理后安全放行
    await applyStoreSkin(get, set, ticket, prompt.resolutionId, true)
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
    const state = get()
    const ticket = ++operation
    const surfaceId = state.surfaceId
    const sessionId = state.sessionId
    const playing = state.pluginId
    const resolutionId = state.resolutionId
    // 停止后释放（P2）：先停掉这个插件的播放再卸页面
    if (playing) stopMedia(playing)
    set({
      phase: 'closed',
      mode: 'large',
      pinned: false,
      morph: null,
      collapsedFrame: null,
      sessionId: '',
      surfaceId: null,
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
    })
    void hostCall('surface.container.close', { surfaceId, sessionId })
    // 立即失效本次皮肤注册：不等到两帧后，避免重入新会话时旧注册残留
    if (resolutionId) {
      void bridge.call('surface.skin.clear', { resolutionId }).catch(() => {})
    }
    await afterUnmount()
    if (ticket !== operation) return
    await trimOnce()
    await sampleMb()
  },
}))
