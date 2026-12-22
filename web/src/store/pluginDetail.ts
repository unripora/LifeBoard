import { create } from 'zustand'
import { bridge } from '../bridge'
import type {
  PluginInstanceDto,
  PluginNodeDto,
  PluginRawDto,
  PluginRowDto,
} from '../bridge/types'
import { usePlugins } from './plugins'
import { usePluginWeb } from './pluginWeb'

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
  /** 当前查看的账号实例；默认账号为空串 */
  instanceId: string
  instances: PluginInstanceDto[]
  info: PluginRowDto | null
  root: PluginNodeDto | null
  /** 详情节点仍在后台生成（首次无缓存/缓存过期刷新中），界面显示占位而非“没有内容” */
  rootLoading: boolean
  raw: PluginRawDto | null
  loading: boolean
  rawLoading: boolean
  busy: boolean
  /** 插件已不在盘上（宿主明确返回信息为 null），页面据此回列表 */
  missing: boolean
  /** 最近一次读取详情失败的原因；成功后清空。失败不等于插件不存在 */
  error: string | null
  message: string | null
  range: RawRangeKey
  customFrom: string
  customTo: string

  load: (pluginId: string, instanceId?: string) => Promise<void>
  /** 静默重拉详情节点（不闪 loading）：有绑定节点时页面按轮询调用 */
  refresh: (pluginId: string) => Promise<void>
  selectRange: (range: RawRangeKey, from?: string, to?: string) => Promise<void>
  /** 新建账号实例并返回新实例 id；失败返回 null */
  createInstance: (pluginId: string, label?: string) => Promise<string | null>
  renameInstance: (pluginId: string, instanceId: string, label: string) => Promise<boolean>
  deleteInstance: (pluginId: string, instanceId: string) => Promise<boolean>
  /**
   * 以下操作都显式传入页面路由里的 pluginId：与 store 当前插件不一致时直接放弃，
   * 杜绝旧插件晚到响应改写 store 后把操作作用到错误插件上。
   */
  runAction: (pluginId: string, actionId: string, value?: string) => Promise<void>
  runSessionSubmit: (pluginId: string, key: string, text: string) => Promise<void>
  revoke: (pluginId: string) => Promise<void>
  clearData: (pluginId: string) => Promise<void>
  uninstall: (pluginId: string, clearData: boolean) => Promise<boolean>
  consumeMessage: () => void
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const usePluginDetail = create<PluginDetailStore>((set, get) => {
  /** 每次切换路由插件递增，拦截 A→B→A 时 A 的旧响应。 */
  let viewGeneration = 0
  let detailRequestSeq = 0
  let rawRequestSeq = 0
  let detailPollTimer: ReturnType<typeof setTimeout> | null = null
  let detailPollAttempts = 0

  /** 操作目标必须仍是发起操作时展示的插件与账号实例。 */
  const isCurrent = (
    pluginId: string,
    instanceId = get().instanceId,
    generation = viewGeneration,
  ) =>
    !!pluginId &&
    get().pluginId === pluginId &&
    get().instanceId === instanceId &&
    generation === viewGeneration

  /**
   * 拉详情信息与节点树。
   *
   * - 响应回来时若页面已切到别的插件（或同插件已有更新请求），整包丢弃。
   * - 只有宿主明确返回 `info === null` 才判「插件不存在」；调用失败（超时、偶发错误）
   *   保留上一份数据、只记录错误，轮询照常继续，下次成功即恢复。
   */
  async function loadDetail(pluginId: string) {
    const instanceId = get().instanceId
    const generation = viewGeneration
    const requestSeq = ++detailRequestSeq
    try {
      const detail = await bridge.call('plugin.detail', { pluginId, instanceId })
      if (!isCurrent(pluginId, instanceId, generation) || requestSeq !== detailRequestSeq) return
      set({
        info: detail.info,
        root: detail.root,
        rootLoading: detail.rootLoading === true,
        instances: detail.instances ?? [],
        loading: false,
        missing: detail.info === null,
        error: null,
      })
      // 详情先出宿主信息，detailUi 后台刷新期间短暂轮询回填节点。
      // 单次 detailUi 可能包含网络请求（数秒），轮询窗口放宽到约 15 秒。
      if ((detail.rootLoading || detail.refreshing) && detailPollAttempts < 30) {
        detailPollAttempts += 1
        if (detailPollTimer) clearTimeout(detailPollTimer)
        detailPollTimer = setTimeout(() => {
          if (isCurrent(pluginId, instanceId, generation)) void loadDetail(pluginId)
        }, 500)
      } else if (!detail.rootLoading && !detail.refreshing) {
        detailPollAttempts = 0
      }
    } catch (error) {
      if (!isCurrent(pluginId, instanceId, generation) || requestSeq !== detailRequestSeq) return
      const text = `读取插件信息失败：${errorText(error)}`
      set((state) => ({
        loading: false,
        error: text,
        // 只在首次失败时弹提示：轮询持续失败不反复刷屏
        message: state.error ? state.message : text,
      }))
    }
  }

  async function loadRaw() {
    const { pluginId, instanceId, range, customFrom, customTo } = get()
    if (!pluginId) return
    const generation = viewGeneration
    const requestSeq = ++rawRequestSeq
    const { from, to } = rangeToDates(range, customFrom, customTo)
    set({ rawLoading: true })
    try {
      const raw = await bridge.call('plugin.detail.raw', { pluginId, instanceId, from, to })
      if (!isCurrent(pluginId, instanceId, generation) || requestSeq !== rawRequestSeq) return
      set({ raw, rawLoading: false })
    } catch (error) {
      if (!isCurrent(pluginId, instanceId, generation) || requestSeq !== rawRequestSeq) return
      set({ raw: null, rawLoading: false, message: `读取原始数据失败：${errorText(error)}` })
    }
  }

  return {
    pluginId: null,
    instanceId: '',
    instances: [],
    info: null,
    root: null,
    rootLoading: false,
    raw: null,
    loading: true,
    rawLoading: false,
    busy: false,
    missing: false,
    error: null,
    message: null,
    range: 'LAST7',
    customFrom: daysAgo(6),
    customTo: ymd(new Date()),

    async load(pluginId, instanceId = '') {
      // 切换插件或账号时让旧页面的请求与操作全部失效，避免新页继承旧 busy/loading。
      if (get().pluginId !== pluginId || get().instanceId !== instanceId) {
        viewGeneration += 1
        detailRequestSeq += 1
        rawRequestSeq += 1
        detailPollAttempts = 0
        if (detailPollTimer) clearTimeout(detailPollTimer)
        set({
          info: null,
          root: null,
          rootLoading: false,
          raw: null,
          message: null,
          busy: false,
          rawLoading: false,
        })
      }
      set({ loading: true, pluginId, instanceId, missing: false, error: null })
      const generation = viewGeneration
      await loadDetail(pluginId)
      if (!isCurrent(pluginId, instanceId, generation)) return
      await loadRaw()
    },

    async refresh(pluginId) {
      // 页面已切走的轮询直接忽略
      if (get().pluginId !== pluginId) return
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

    async createInstance(pluginId, label) {
      try {
        const created = await bridge.call('plugin.instance.create', { pluginId, label })
        await loadDetail(pluginId)
        return created.instanceId
      } catch (error) {
        set({ message: `添加账号失败：${errorText(error)}` })
        return null
      }
    },

    async renameInstance(pluginId, instanceId, label) {
      if (!label.trim()) return false
      try {
        const ok = await bridge.call('plugin.instance.rename', {
          pluginId,
          instanceId,
          label: label.trim(),
        })
        if (!ok) throw new Error('宿主未更新实例名')
        await loadDetail(pluginId)
        return true
      } catch (error) {
        set({ message: `重命名失败：${errorText(error)}` })
        return false
      }
    },

    async deleteInstance(pluginId, instanceId) {
      try {
        const ok = await bridge.call('plugin.instance.delete', { pluginId, instanceId })
        if (!ok) throw new Error('宿主未删除实例')
        if (get().instanceId === instanceId) {
          // 切回默认账号，历史数据仍在
          set({ instanceId: '', raw: null })
        }
        await loadDetail(pluginId)
        await loadRaw()
        return true
      } catch (error) {
        set({ message: `删除账号失败：${errorText(error)}` })
        return false
      }
    },

    async runAction(pluginId, actionId, value) {
      const generation = viewGeneration
      if (!isCurrent(pluginId, get().instanceId, generation)) return
      set({ busy: true })
      try {
        const result = await bridge.call('plugin.action', {
          pluginId,
          actionId,
          value,
          instanceId: get().instanceId,
        })
        if (!isCurrent(pluginId, get().instanceId, generation)) return
        set({ busy: false, message: result.message ?? (result.ok ? null : '操作失败') })
        // 插件动作可能改动它自己的展示内容：成功后重拉信息与节点树
        if (result.ok) await loadDetail(pluginId)
      } catch (error) {
        if (!isCurrent(pluginId, get().instanceId, generation)) return
        set({ busy: false, message: `操作失败：${errorText(error)}` })
      }
    },

    async runSessionSubmit(pluginId, key, text) {
      const generation = viewGeneration
      if (!isCurrent(pluginId, get().instanceId, generation) || !text.trim()) return
      set({ busy: true })
      try {
        const result = await bridge.call('plugin.session.submit', {
          pluginId,
          key,
          text,
          instanceId: get().instanceId,
        })
        if (!isCurrent(pluginId, get().instanceId, generation)) return
        set({ busy: false, message: result.message ?? (result.ok ? null : '发送失败') })
        if (result.ok) await loadDetail(pluginId)
      } catch (error) {
        if (!isCurrent(pluginId, get().instanceId, generation)) return
        set({ busy: false, message: `发送失败：${errorText(error)}` })
      }
    },

    async revoke(pluginId) {
      const generation = viewGeneration
      if (!isCurrent(pluginId, get().instanceId, generation)) return
      try {
        const ok = await bridge.call('plugin.enabled', { pluginId, enabled: false })
        if (!ok) throw new Error('宿主未能停止插件')
        usePluginWeb.getState().invalidate(pluginId)
        void usePlugins.getState().load()
        if (!isCurrent(pluginId, get().instanceId, generation)) return
        set({ message: '已停止使用，插件不再调度' })
        await loadDetail(pluginId)
      } catch (error) {
        if (isCurrent(pluginId, get().instanceId, generation)) {
          set({ message: `停止使用失败：${errorText(error)}` })
        }
      }
    },

    async clearData(pluginId) {
      const generation = viewGeneration
      if (!isCurrent(pluginId, get().instanceId, generation)) return
      try {
        const ok = await bridge.call('plugin.clearData', { pluginId })
        if (!ok) throw new Error('插件可能正在执行后台任务，请等任务结束后重试')
        void usePlugins.getState().load()
        if (!isCurrent(pluginId, get().instanceId, generation)) return
        set({ message: '已清除插件数据' })
        await loadDetail(pluginId)
        if (!isCurrent(pluginId, get().instanceId, generation)) return
        await loadRaw()
      } catch (error) {
        if (isCurrent(pluginId, get().instanceId, generation)) {
          set({ message: `清除数据失败：${errorText(error)}` })
        }
      }
    },

    async uninstall(pluginId, clearData) {
      const generation = viewGeneration
      if (!isCurrent(pluginId, get().instanceId, generation)) return false
      try {
        const ok = await bridge.call('plugin.uninstall', { pluginId, clearData })
        if (!ok) throw new Error('插件可能正在执行后台任务，请等任务结束后重试')
        usePluginWeb.getState().invalidate(pluginId)
        void usePlugins.getState().load()
        // 旧插件的卸载完成后不能触发新详情页的跳转。
        return isCurrent(pluginId, get().instanceId, generation)
      } catch (error) {
        if (isCurrent(pluginId, get().instanceId, generation)) {
          set({ message: `卸载失败：${errorText(error)}` })
        }
        return false
      }
    },

    consumeMessage() {
      set({ message: null })
    },
  }
})
