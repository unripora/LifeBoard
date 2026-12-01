import { create } from 'zustand'
import { bridge } from '../bridge'
import type { PluginWebPageDto } from '../bridge/types'

/**
 * 插件网页入口缓存（M7）。
 *
 * 一张页签里同一个插件的多张卡共用一次 `plugin.web.page`：
 * 页面 HTML 动辄几十 KB，按卡各拉一次没有意义。`checked` 用来区分
 * 「还没问」与「问了但没有网页入口」，后者才回落到节点协议。
 *
 * - 并发：同一插件的在途请求共用一个 Promise，多张卡同时挂载只问一次。
 * - 失败：只记 `errors`、不标 `checked`，下次 `load` 会重试；
 *   调用方可把「有错误」当作暂时回落到节点协议。
 * - 失效：插件安装 / 覆盖 / 启停 / 卸载成功后调用 `invalidate`，下次挂载重新拉取。
 */
interface PluginWebStore {
  pages: Record<string, PluginWebPageDto | null>
  checked: Record<string, boolean>
  errors: Record<string, string | null>
  load: (pluginId: string) => Promise<void>
  /** 让某个插件（不传则全部）的缓存失效 */
  invalidate: (pluginId?: string) => void
  reset: () => void
}

/** 在途请求：pluginId → Promise */
const inflight = new Map<string, Promise<void>>()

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

export const usePluginWeb = create<PluginWebStore>((set, get) => ({
  pages: {},
  checked: {},
  errors: {},

  async load(pluginId) {
    if (!pluginId) return
    ensureChangeSubscription()
    if (get().checked[pluginId]) return
    const running = inflight.get(pluginId)
    if (running) return running
    const gen = genOf(pluginId)
    const task = (async () => {
      try {
        const page = await bridge.call('plugin.web.page', { pluginId })
        if (gen !== genOf(pluginId)) return
        set((state) => ({
          pages: { ...state.pages, [pluginId]: page },
          checked: { ...state.checked, [pluginId]: true },
          errors: { ...state.errors, [pluginId]: null },
        }))
      } catch (error) {
        if (gen !== genOf(pluginId)) return
        // 失败不标记 checked：允许后续重试，不把一次偶发错误永久缓存
        set((state) => ({
          errors: {
            ...state.errors,
            [pluginId]: error instanceof Error ? error.message : String(error),
          },
        }))
      }
    })().finally(() => {
      if (inflight.get(pluginId) === task) inflight.delete(pluginId)
    })
    inflight.set(pluginId, task)
    return task
  },

  invalidate(pluginId) {
    if (pluginId === undefined) {
      allGeneration += 1
      inflight.clear()
      set({ pages: {}, checked: {}, errors: {} })
      return
    }
    generations.set(pluginId, (generations.get(pluginId) ?? 0) + 1)
    inflight.delete(pluginId)
    set((state) => {
      const pages = { ...state.pages }
      const checked = { ...state.checked }
      const errors = { ...state.errors }
      delete pages[pluginId]
      delete checked[pluginId]
      delete errors[pluginId]
      return { pages, checked, errors }
    })
  },

  reset() {
    get().invalidate()
  },
}))
