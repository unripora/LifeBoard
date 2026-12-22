import { create } from 'zustand'
import { bridge } from '../bridge'
import type { PluginWebPageDto } from '../bridge/types'

/**
 * 插件网页入口缓存（M7）。
 *
 * - `view`：卡片/详情页使用的静态入口，可缓存；键包含 `{pluginId, instanceId, purpose}`。
 * - `surface`：沉浸页每次进入/恢复都独立查询，不命中永久缓存；
 *   180s 缓存属于插件自己的测速结果，不在前端复用。
 *
 * - 并发：view 同一键共用在途请求，surface 同一键只接受最后一次请求。
 * - 失败：只记 `errors`、不标 `checked`，下次 `load` 会重试。
 * - 失效：插件安装/覆盖/启停/卸载、配置变化后调用 `invalidate`。
 */
interface PluginWebStore {
  pages: Record<string, PluginWebPageDto | null>
  checked: Record<string, boolean>
  errors: Record<string, string | null>
  /** 读取 view 页面；同一实例只问一次 */
  load: (pluginId: string, instanceId?: string) => Promise<void>
  /**
   * 重新解析 surface 页面；不读 checked 缓存。
   * `route` 是站内位置（卡片的 `launchRoute`），由插件自己拼进地址；空串等同首页。
   */
  resolveSurface: (
    pluginId: string,
    instanceId?: string,
    route?: string,
  ) => Promise<PluginWebPageDto | null>
  /** 让某个插件（不传则全部）的缓存失效 */
  invalidate: (pluginId?: string) => void
  reset: () => void
}

/** 页面缓存键：用途 + 插件 + 实例 */
export function pluginWebKey(
  pluginId: string,
  instanceId = '',
  purpose: 'view' | 'surface' = 'view',
): string {
  return `${purpose}\u0000${pluginId}\u0000${instanceId}`
}

/** 在途请求：缓存键 → Promise */
const inflight = new Map<string, Promise<unknown>>()
/** 同一沉浸页只接受最后一次解析；请求结束或失效时释放标识。 */
const surfaceRequests = new Map<string, symbol>()

/** surface 解析缓存：自然键（插件 + 实例 + 站内位置）→ 结果与过期时间 */
const SURFACE_CACHE_TTL_MS = 5 * 60_000
interface SurfaceCacheEntry {
  page: PluginWebPageDto
  expiresAt: number
  gen: string
}
const surfaceCache = new Map<string, SurfaceCacheEntry>()
const surfaceCacheKey = (pluginId: string, instanceId: string, route: string) =>
  `${pluginId}\u0000${instanceId}\u0000${route}`

/** 后台重解析：只更新缓存，不写入当前页面状态，避免打断用户输入 */
function refreshSurfaceCache(pluginId: string, instanceId: string, route: string): void {
  const gen = genOf(pluginId)
  const cacheKey = surfaceCacheKey(pluginId, instanceId, route)
  void bridge
    .call('plugin.web.page', {
      pluginId,
      instanceId,
      purpose: 'surface',
      ...(route ? { route } : {}),
    })
    .then((page: PluginWebPageDto | null) => {
      if (!page || gen !== genOf(pluginId)) return
      surfaceCache.set(cacheKey, {
        page,
        expiresAt: Date.now() + SURFACE_CACHE_TTL_MS,
        gen,
      })
    })
    .catch(() => {
      // 后台刷新失败保留旧缓存，下次进入再重试
    })
}

/** 失效代数（按插件）：invalidate 后该插件在途请求的结果作废，不写回旧页面 */
const generations = new Map<string, number>()
/** 全量失效代数：invalidate() 不带参数时递增 */
let allGeneration = 0

const genOf = (pluginId: string) => `${allGeneration}:${generations.get(pluginId) ?? 0}`

/**
 * 宿主推送 `plugin.changed`（载荷 `{ pluginId }`）时按插件失效；无 pluginId 则全部失效。
 * 首次 load 时才订阅：模块加载期桥可能尚未就绪。
 */
let changeSubscribed = false
function ensureChangeSubscription() {
  if (changeSubscribed) return
  changeSubscribed = true
  bridge.on('plugin.changed', (payload) => {
    const pluginId =
      payload && typeof payload === 'object' && 'pluginId' in payload
        ? (payload as { pluginId?: unknown }).pluginId
        : undefined
    usePluginWeb.getState().invalidate(typeof pluginId === 'string' ? pluginId : undefined)
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const usePluginWeb = create<PluginWebStore>((set, get) => ({
  pages: {},
  checked: {},
  errors: {},

  async load(pluginId, instanceId = '') {
    if (!pluginId) return
    ensureChangeSubscription()
    const key = pluginWebKey(pluginId, instanceId, 'view')
    if (get().checked[key]) return
    const running = inflight.get(key)
    if (running) return running as Promise<void>
    const gen = genOf(pluginId)
    const task = (async () => {
      try {
        const page = await bridge.call('plugin.web.page', { pluginId, instanceId, purpose: 'view' })
        if (gen !== genOf(pluginId)) return
        set((state) => ({
          pages: { ...state.pages, [key]: page },
          checked: { ...state.checked, [key]: true },
          errors: { ...state.errors, [key]: null },
        }))
      } catch (error) {
        if (gen !== genOf(pluginId)) return
        set((state) => ({
          errors: { ...state.errors, [key]: errorMessage(error) },
        }))
      }
    })().finally(() => {
      if (inflight.get(key) === task) inflight.delete(key)
    })
    inflight.set(key, task)
    return task
  },

  async resolveSurface(pluginId, instanceId = '', route = '') {
    if (!pluginId) return null
    ensureChangeSubscription()
    const key = pluginWebKey(pluginId, instanceId, 'surface')
    const gen = genOf(pluginId)
    // 命中未过期的解析缓存：立刻返回并后台重解析（结果只更新缓存，下次进入生效）
    const cacheKey = surfaceCacheKey(pluginId, instanceId, route)
    const cached = surfaceCache.get(cacheKey)
    if (cached && cached.gen === gen && cached.expiresAt > Date.now()) {
      set((state) => ({
        pages: { ...state.pages, [key]: cached.page },
        errors: { ...state.errors, [key]: null },
      }))
      refreshSurfaceCache(pluginId, instanceId, route)
      return cached.page
    }
    if (cached && (cached.gen !== gen || cached.expiresAt <= Date.now())) {
      surfaceCache.delete(cacheKey)
    }
    // 每次进入都独立解析；同一缓存键只有最后一次请求能写回。
    const request = Symbol(key)
    surfaceRequests.set(key, request)
    const isCurrent = () =>
      gen === genOf(pluginId) && surfaceRequests.get(key) === request
    // 保留上一次解析结果直到新结果返回：进入/从折叠恢复时不会闪出占位页；
    // 同一缓存键仍只有最后一次请求能写回。
    set((state) => ({
      errors: { ...state.errors, [key]: null },
    }))
    const task = (async () => {
      try {
        const page = await bridge.call('plugin.web.page', {
          pluginId,
          instanceId,
          purpose: 'surface',
          // 空 route 不传，保持旧请求形状（老宿主不认识这个字段）
          ...(route ? { route } : {}),
        })
        if (!isCurrent()) return null
        if (page) {
          surfaceCache.set(cacheKey, {
            page,
            expiresAt: Date.now() + SURFACE_CACHE_TTL_MS,
            gen,
          })
        }
        set((state) => ({
          pages: { ...state.pages, [key]: page },
          errors: { ...state.errors, [key]: null },
        }))
        return page
      } catch (error) {
        if (!isCurrent()) return null
        set((state) => ({
          errors: { ...state.errors, [key]: errorMessage(error) },
        }))
        return null
      }
    })().finally(() => {
      if (surfaceRequests.get(key) === request) surfaceRequests.delete(key)
    })
    return task
  },

  invalidate(pluginId) {
    if (pluginId === undefined) {
      allGeneration += 1
      inflight.clear()
      surfaceRequests.clear()
      surfaceCache.clear()
      set({ pages: {}, checked: {}, errors: {} })
      return
    }
    generations.set(pluginId, (generations.get(pluginId) ?? 0) + 1)
    for (const cacheKey of [...surfaceCache.keys()]) {
      if (cacheKey.startsWith(`${pluginId}\u0000`)) surfaceCache.delete(cacheKey)
    }
    const prefix = `\u0000${pluginId}\u0000`
    for (const key of [...inflight.keys()]) {
      if (key.includes(prefix)) inflight.delete(key)
    }
    for (const key of [...surfaceRequests.keys()]) {
      if (key.includes(prefix)) surfaceRequests.delete(key)
    }
    set((state) => {
      const pages = { ...state.pages }
      const checked = { ...state.checked }
      const errors = { ...state.errors }
      for (const key of Object.keys(pages)) {
        if (key.includes(prefix)) delete pages[key]
      }
      for (const key of Object.keys(checked)) {
        if (key.includes(prefix)) delete checked[key]
      }
      for (const key of Object.keys(errors)) {
        if (key.includes(prefix)) delete errors[key]
      }
      return { pages, checked, errors }
    })
  },

  reset() {
    get().invalidate()
  },
}))
