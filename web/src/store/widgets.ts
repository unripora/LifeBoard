import { create } from 'zustand'
import { bridge } from '../bridge'
import type { ActionResultDto, PluginNodeDto, PluginWidgetDto } from '../bridge/types'

/**
 * 插件卡片（M5b-E）。
 *
 * 列表与树分开缓存：列表只在「添加卡片」弹窗里用；树按卡片各取一份，
 * 一张插件卡刷新不该把别的卡一起重画。阶段 E 的刷新策略是
 * 「动作成功后重拉该卡 + 窗口重新聚焦时重拉」，实时推送随 M6 收口。
 */
interface WidgetsStore {
  list: PluginWidgetDto[] | null
  listError: string | null
  /** key = `${pluginId}/${widgetId}[@instanceId]`；null 表示插件缺失或已移除该卡片 */
  trees: Record<string, PluginNodeDto | null>
  loading: Record<string, boolean>
  errors: Record<string, string | null>
  loadList: () => Promise<void>
  loadTree: (pluginId: string, widgetId: string, instanceId?: string) => Promise<void>
  action: (
    pluginId: string,
    widgetId: string,
    actionId: string,
    value?: string,
    instanceId?: string,
  ) => Promise<ActionResultDto>
  /** 把输入投给插件的会话源（chat composer，M6）；成功后重拉该卡片 */
  submitSession: (
    pluginId: string,
    widgetId: string,
    key: string,
    text: string,
    instanceId?: string,
  ) => Promise<ActionResultDto>
  /** 对含绑定节点的树做近实时轮询；页面隐藏时跳过 */
  startPolling: (pluginId: string, widgetId: string, instanceId?: string) => void
  stopPolling: (pluginId: string, widgetId: string, instanceId?: string) => void
}

/** 卡片树的缓存键：默认账号沿用旧格式，兼容升级前的缓存 */
export const widgetCacheKey = (pluginId: string, widgetId: string, instanceId = '') => {
  const base = `${pluginId}/${widgetId}`
  return instanceId ? `${base}@${instanceId}` : base
}

const keyOf = widgetCacheKey

/** 轮询定时器：key → timer。只对含绑定节点的树生效，页面隐藏时跳过 */
const pollTimers = new Map<string, ReturnType<typeof setInterval>>()

/** 树里是否有绑定节点（只有这些需要靠重拉逼近实时） */
function hasBoundNodes(node: PluginNodeDto | null | undefined): boolean {
  if (!node) return false
  if (node.bound || node.enabledBound || node.itemsBound) return true
  if (node.type === 'chat') return true
  if (node.children?.some(hasBoundNodes)) return true
  if (node.fallback?.some(hasBoundNodes)) return true
  if (node.items?.some((row) => row.some(hasBoundNodes))) return true
  return false
}

export const useWidgets = create<WidgetsStore>((set, get) => ({
  list: null,
  listError: null,
  trees: {},
  loading: {},
  errors: {},

  async loadList() {
    try {
      const list = await bridge.call('panel.widget.list', undefined)
      set({ list, listError: null })
    } catch (error) {
      set({
        list: [],
        listError: error instanceof Error ? error.message : String(error),
      })
    }
  },

  async loadTree(pluginId, widgetId, instanceId = '') {
    const key = keyOf(pluginId, widgetId, instanceId)
    set((state) => ({ loading: { ...state.loading, [key]: true } }))
    try {
      const result = await bridge.call('panel.widget.tree', {
        pluginId,
        widgetId,
        instanceId,
      })
      set((state) => ({
        trees: { ...state.trees, [key]: result.root },
        loading: { ...state.loading, [key]: false },
        errors: { ...state.errors, [key]: null },
      }))
    } catch (error) {
      // 失败保留上一棵树：偶发错误不该清空卡片，更不能让轮询因树变 null 而永久停止
      set((state) => ({
        loading: { ...state.loading, [key]: false },
        errors: {
          ...state.errors,
          [key]: error instanceof Error ? error.message : String(error),
        },
      }))
    }
  },

  async action(pluginId, widgetId, actionId, value, instanceId = '') {
    const result = await bridge.call('plugin.action', { pluginId, actionId, value, instanceId })
    // 插件要求刷新时树可能整体替换：统一重拉，不区分 ActionResult 分支
    if (result.ok) await get().loadTree(pluginId, widgetId, instanceId)
    return result
  },

  async submitSession(pluginId, widgetId, key, text, instanceId = '') {
    const result = await bridge.call('plugin.session.submit', {
      pluginId,
      key,
      text,
      instanceId,
    })
    // 用户消息与对方回复都通过绑定源回灌，重拉后可见
    if (result.ok) await get().loadTree(pluginId, widgetId, instanceId)
    return result
  },

  startPolling(pluginId, widgetId, instanceId = '') {
    const key = keyOf(pluginId, widgetId, instanceId)
    if (pollTimers.has(key)) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      // 首次请求就失败时还没有树，也必须重试，不能永远等不到绑定节点。
      if (!get().errors[key] && !hasBoundNodes(get().trees[key])) return
      void get().loadTree(pluginId, widgetId, instanceId)
    }, 4000)
    pollTimers.set(key, timer)
  },

  stopPolling(pluginId, widgetId, instanceId = '') {
    const key = keyOf(pluginId, widgetId, instanceId)
    const timer = pollTimers.get(key)
    if (timer) clearInterval(timer)
    pollTimers.delete(key)
  },
}))
