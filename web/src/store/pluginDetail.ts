import { create } from 'zustand'
import { bridge } from '../bridge'
import type { PluginNodeDto, PluginRawDto, PluginRowDto } from '../bridge/types'
import { usePlugins } from './plugins'

/** 详情页时间段（与 Compose 的 RawRange 对齐，「全部」= from 为 null） */
export type RawRangeKey = 'TODAY' | 'YESTERDAY' | 'LAST7' | 'LAST30' | 'ALL' | 'CUSTOM'

const pad = (value: number) => String(value).padStart(2, '0')

/** 本地日期 yyyy-MM-dd；不用 toISOString，避免东八区被折到前一天 */
function ymd(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function daysAgo(days: number): string {
  const date = new Date()
  date.setDate(date.getDate() - days)
  return ymd(date)
}

/** 时间段 → `[from, to]`；日期由前端按本地日历算，Kotlin 侧只负责查库 */
function rangeToDates(
  range: RawRangeKey,
  customFrom: string,
  customTo: string,
): { from: string | null; to: string } {
  const today = ymd(new Date())
  switch (range) {
    case 'TODAY':
      return { from: today, to: today }
    case 'YESTERDAY': {
      const yesterday = daysAgo(1)
      return { from: yesterday, to: yesterday }
    }
    case 'LAST7':
      return { from: daysAgo(6), to: today }
    case 'LAST30':
      return { from: daysAgo(29), to: today }
    case 'CUSTOM':
      return { from: customFrom || null, to: customTo || today }
    case 'ALL':
    default:
      return { from: null, to: today }
  }
}

interface PluginDetailStore {
  pluginId: string | null
  info: PluginRowDto | null
  root: PluginNodeDto | null
  raw: PluginRawDto | null
  loading: boolean
  rawLoading: boolean
  busy: boolean
  /** 插件已不在盘上（信息为 null），页面据此回列表 */
  missing: boolean
  message: string | null
  range: RawRangeKey
  customFrom: string
  customTo: string

  load: (pluginId: string) => Promise<void>
  /** 静默重拉详情节点（不闪 loading）：有绑定节点时页面按轮询调用 */
  refresh: (pluginId: string) => Promise<void>
  selectRange: (range: RawRangeKey, from?: string, to?: string) => Promise<void>
  runAction: (actionId: string, value?: string) => Promise<void>
  runSessionSubmit: (key: string, text: string) => Promise<void>
  revoke: () => Promise<void>
  clearData: () => Promise<void>
  uninstall: (clearData: boolean) => Promise<boolean>
  consumeMessage: () => void
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const usePluginDetail = create<PluginDetailStore>((set, get) => {
  /** 单块失败不该拖垮整页：信息失败才算「插件不存在」 */
  async function loadDetail(pluginId: string) {
    try {
      const detail = await bridge.call('plugin.detail', { pluginId })
      set({
        pluginId,
        info: detail.info,
        root: detail.root,
        loading: false,
        missing: detail.info === null,
      })
    } catch (error) {
      set({
        loading: false,
        info: null,
        root: null,
        missing: true,
        message: `读取插件信息失败：${errorText(error)}`,
      })
    }
  }

  async function loadRaw() {
    const { pluginId, range, customFrom, customTo } = get()
    if (!pluginId) return
    const { from, to } = rangeToDates(range, customFrom, customTo)
    set({ rawLoading: true })
    try {
      const raw = await bridge.call('plugin.detail.raw', { pluginId, from, to })
      set({ raw, rawLoading: false })
    } catch (error) {
      set({ raw: null, rawLoading: false, message: `读取原始数据失败：${errorText(error)}` })
    }
  }

  return {
    pluginId: null,
    info: null,
    root: null,
    raw: null,
    loading: true,
    rawLoading: false,
    busy: false,
    missing: false,
    message: null,
    range: 'LAST7',
    customFrom: daysAgo(6),
    customTo: ymd(new Date()),

    async load(pluginId) {
      set({ loading: true, pluginId, missing: false })
      await loadDetail(pluginId)
      await loadRaw()
    },

    async refresh(pluginId) {
      await loadDetail(pluginId)
    },

    async selectRange(range, from, to) {
      set((state) => ({
        range,
        customFrom: from ?? state.customFrom,
        customTo: to ?? state.customTo,
      }))
      await loadRaw()
    },

    async runAction(actionId, value) {
      const pluginId = get().pluginId
      if (!pluginId) return
      set({ busy: true })
      try {
        const result = await bridge.call('plugin.action', { pluginId, actionId, value })
        set({ busy: false, message: result.message ?? (result.ok ? null : '操作失败') })
        // 插件动作可能改动它自己的展示内容：成功后重拉信息与节点树
        if (result.ok) await loadDetail(pluginId)
      } catch (error) {
        set({ busy: false, message: `操作失败：${errorText(error)}` })
      }
    },

    async runSessionSubmit(key, text) {
      const pluginId = get().pluginId
      if (!pluginId || !text.trim()) return
      set({ busy: true })
      try {
        const result = await bridge.call('plugin.session.submit', { pluginId, key, text })
        set({ busy: false, message: result.message ?? (result.ok ? null : '发送失败') })
        if (result.ok) await loadDetail(pluginId)
      } catch (error) {
        set({ busy: false, message: `发送失败：${errorText(error)}` })
      }
    },

    async revoke() {
      const { pluginId } = get()
      if (!pluginId) return
      try {
        await bridge.call('plugin.enabled', { pluginId, enabled: false })
        set({ message: '已停止使用，插件不再调度' })
        void usePlugins.getState().load()
        await loadDetail(pluginId)
      } catch (error) {
        set({ message: `停止使用失败：${errorText(error)}` })
      }
    },

    async clearData() {
      const { pluginId } = get()
      if (!pluginId) return
      try {
        await bridge.call('plugin.clearData', { pluginId })
        set({ message: '已清除插件数据' })
        void usePlugins.getState().load()
        await loadDetail(pluginId)
        await loadRaw()
      } catch (error) {
        set({ message: `清除数据失败：${errorText(error)}` })
      }
    },

    async uninstall(clearData) {
      const { pluginId } = get()
      if (!pluginId) return false
      try {
        await bridge.call('plugin.uninstall', { pluginId, clearData })
        void usePlugins.getState().load()
        return true
      } catch (error) {
        set({ message: `卸载失败：${errorText(error)}` })
        return false
      }
    },

    consumeMessage() {
      set({ message: null })
    },
  }
})
