import { create } from 'zustand'
import { bridge } from '../bridge'
import type {
  CardAddResultDto,
  PanelListDto,
  PanelOverviewDto,
  PanelTabDto,
} from '../bridge/types'

/**
 * 页签布局（`panel.list`）的共享缓存。
 *
 * 页签壳与面板页都要用同一份数据：壳画导航、面板页取当前页签的卡片。
 * 分开各调一次 `panel.list` 会读两遍库，且两次返回可能落在不同的
 * 写入时刻上，导航与内容对不上。所以这里只取一次，两处共用。
 *
 * 写操作（增删改、显隐、排序）落库后统一重新拉一次 `panel.list`：
 * 页签数量很少，重拉比在内存里模拟事务简单，也不会出现
 * 「前端以为删掉了、库里还在」的漂移。
 */
interface PanelsStore {
  data: PanelListDto | null
  ready: boolean
  error: string | null
  /** 当前页签的面板读数（M5b-A）；切页签时整体替换 */
  overview: PanelOverviewDto | null
  overviewTabId: string | null
  overviewError: string | null
  load: () => Promise<void>
  refresh: () => Promise<void>
  loadOverview: (tabId: string) => Promise<void>
  refreshOverview: (tabId: string) => Promise<void>
  createTab: (name: string) => Promise<string>
  renameTab: (tabId: string, name: string) => Promise<boolean>
  deleteTab: (tabId: string) => Promise<boolean>
  moveTab: (tabId: string, to: number) => Promise<boolean>
  setTabEnabled: (tabId: string, enabled: boolean) => Promise<boolean>
  /** 卡片写操作（M5b-B）：落库后统一重拉布局与当前页签读数 */
  addCard: (params: {
    tabId: string
    type: string
    sourceKey?: string
    metricKey?: string
    /** 指标卡绑定的账号实例；默认实例为空串 */
    instanceId?: string
    configJson?: string
  }) => Promise<CardAddResultDto>
  deleteCard: (tabId: string, cardId: string) => Promise<boolean>
  setCardEnabled: (cardId: string, enabled: boolean) => Promise<boolean>
  moveCard: (tabId: string, cardId: string, to: number) => Promise<boolean>
  moveCardToTab: (cardId: string, fromTabId: string, toTabId: string) => Promise<boolean>
  updateCardConfig: (tabId: string, cardId: string, configJson: string) => Promise<boolean>
  /** 指标卡换源（S2）：保留卡片位置 */
  rebindCardMetric: (
    tabId: string,
    cardId: string,
    sourceKey: string,
    metricKey: string | null,
    instanceId?: string,
  ) => Promise<boolean>
  /** 页签删空或全隐藏时恢复默认（S2） */
  restoreTabs: () => Promise<boolean>
}

/** 在途请求：壳与页面几乎同时挂载，避免并发触发两次读库 */
let inflight: Promise<void> | null = null

/** 读数请求序号：只有最新一次 `refreshOverview` 的响应能落进 store */
let overviewSeq = 0

/**
 * 卡片写入后的统一刷新：布局变了（增删排序）与读数变了（指标卡）都要重拉。
 *
 * 只刷当前页签读数：`overviewTabId` 就是用户正看着的那一页；
 * 跨页签移动的源页签若不在视野内，下次切过去时会重新读。
 */
async function syncAfterCardWrite(get: () => PanelsStore) {
  await get().refresh()
  const tabId = get().overviewTabId
  if (tabId) await get().refreshOverview(tabId)
}

export const usePanels = create<PanelsStore>((set, get) => ({
  data: null,
  ready: false,
  error: null,
  overview: null,
  overviewTabId: null,
  overviewError: null,

  async load() {
    // 已有数据且上次成功就不再读；失败过则允许重试
    if (get().ready && !get().error) return
    if (inflight) return inflight
    inflight = get().refresh().finally(() => {
      inflight = null
    })
    return inflight
  },

  async refresh() {
    try {
      const result = await bridge.call('panel.list', undefined)
      set({ data: result, ready: true, error: null })
    } catch (error) {
      set({
        ready: true,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },

  async loadOverview(tabId) {
    // 同一页签已有数据且上次成功就不再读；失败过或换了页签则重读
    if (get().overviewTabId === tabId && get().overview && !get().overviewError) return
    await get().refreshOverview(tabId)
  },

  async refreshOverview(tabId) {
    // 发起时就把 overviewTabId 指向目标页签：快速切页签时，晚到的旧页签响应
    // 不能把它改回去。换了页签先清掉上一页读数与错误，避免串页显示。
    const seq = ++overviewSeq
    if (get().overviewTabId !== tabId) {
      set({ overview: null, overviewTabId: tabId, overviewError: null })
    }
    try {
      const result = await bridge.call('panel.overview', { tabId })
      // 已有更新的请求（同页签重拉或切到别的页签）：本次响应过期，丢弃
      if (seq !== overviewSeq) return
      set({ overview: result, overviewTabId: tabId, overviewError: null })
    } catch (error) {
      if (seq !== overviewSeq) return
      set({
        overviewTabId: tabId,
        overviewError: error instanceof Error ? error.message : String(error),
      })
    }
  },

  async createTab(name) {
    const { tabId } = await bridge.call('panel.tab.create', { name })
    await get().refresh()
    return tabId
  },

  async renameTab(tabId, name) {
    const ok = await bridge.call('panel.tab.rename', { tabId, name })
    if (ok) await get().refresh()
    return ok
  },

  async deleteTab(tabId) {
    const ok = await bridge.call('panel.tab.delete', { tabId })
    if (ok) await get().refresh()
    return ok
  },

  async moveTab(tabId, to) {
    const ok = await bridge.call('panel.tab.move', { tabId, to })
    if (ok) await get().refresh()
    return ok
  },

  async setTabEnabled(tabId, enabled) {
    const ok = await bridge.call('panel.tab.enabled', { tabId, enabled })
    if (ok) await get().refresh()
    return ok
  },

  async addCard(params) {
    const result = await bridge.call('panel.card.add', params)
    if (result.ok) await syncAfterCardWrite(get)
    return result
  },

  async deleteCard(tabId, cardId) {
    const ok = await bridge.call('panel.card.delete', { tabId, cardId })
    if (ok) await syncAfterCardWrite(get)
    return ok
  },

  async setCardEnabled(cardId, enabled) {
    const ok = await bridge.call('panel.card.enabled', { cardId, enabled })
    if (ok) await syncAfterCardWrite(get)
    return ok
  },

  async moveCard(tabId, cardId, to) {
    // 乐观重排：松手瞬间就按新顺序渲染。
    // 只等落库再刷新的话，被拖的卡片会先弹回原槽位，等 IPC + 读库回来才跳到新位置，
    // 观感就是「先回到原位，然后才交换」。
    const before = get().data
    const list = before?.cardsByTab[tabId]
    const from = list?.findIndex((card) => card.cardId === cardId) ?? -1
    const target = list ? Math.max(0, Math.min(to, list.length - 1)) : -1
    if (before && list && from >= 0 && from !== target) {
      const next = list.slice()
      const moved = next.splice(from, 1)[0]
      next.splice(target, 0, moved)
      set({
        data: {
          ...before,
          cardsByTab: {
            ...before.cardsByTab,
            [tabId]: next.map((card, index) => ({ ...card, order: index })),
          },
        },
      })
    }
    let ok: boolean
    try {
      ok = await bridge.call('panel.card.move', { tabId, cardId, to })
    } catch (error) {
      // 桥调用抛异常同样要退回操作前的布局，再把异常交给调用方提示
      if (before) set({ data: before })
      throw error
    }
    if (ok) {
      await syncAfterCardWrite(get)
    } else if (before) {
      // 落库失败：退回到操作前的布局，别把乐观结果留在界面上
      set({ data: before })
    }
    return ok
  },

  async moveCardToTab(cardId, fromTabId, toTabId) {
    const ok = await bridge.call('panel.card.moveTab', { cardId, fromTabId, toTabId })
    if (ok) await syncAfterCardWrite(get)
    return ok
  },

  async updateCardConfig(tabId, cardId, configJson) {
    const ok = await bridge.call('panel.card.config', { tabId, cardId, configJson })
    if (ok) await syncAfterCardWrite(get)
    return ok
  },

  async rebindCardMetric(tabId, cardId, sourceKey, metricKey, instanceId) {
    const ok = await bridge.call('panel.card.rebind', {
      tabId,
      cardId,
      sourceKey,
      metricKey,
      instanceId,
    })
    if (ok) await syncAfterCardWrite(get)
    return ok
  },

  async restoreTabs() {
    const ok = await bridge.call('panel.tab.restore', undefined)
    if (ok) await get().refresh()
    return ok
  },
}))

/**
 * 页签对应的 hash 路由。
 *
 * 已接入独立页面的内置页签直达各自路由；其余（指标 / 提醒 / 通知源 /
 * 自检，以及用户自建页签）统一进面板容器，由 `#/panel/:tabId` 决定画哪个页签。
 */
export function tabPath(tab: PanelTabDto): string {
  if (tab.route === 'plugin') return '/plugins'
  if (tab.route === 'settings') return '/settings'
  if (tab.route === 'rules') return '/rules'
  if (tab.route === 'trend') return '/trend'
  if (tab.route === 'metrics') return '/metrics'
  if (tab.route === 'remind') return '/remind'
  if (tab.route === 'notice') return '/notice'
  if (tab.route === 'debug') return '/debug'
  return `/panel/${tab.tabId}`
}

/** 只保留启用中的页签（关闭的页签不进导航，与 Compose 版一致） */
export function enabledTabs(data: PanelListDto | null): PanelTabDto[] {
  return data ? data.tabs.filter((tab) => tab.enabled) : []
}
