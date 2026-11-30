import { create } from 'zustand'
import { bridge } from '../bridge'
import type { RuleEditDto, RuleSaveRequestDto, RuleSaveResultDto, RulesPageDto } from '../bridge/types'

/**
 * 规则页（S3）的共享缓存。
 *
 * 列表、今日计数与授权状态都由 `rules.page` 一次性给出；
 * 写操作（启停、删除、清空今日）落库后统一重拉，避免在内存里模拟一遍
 * 与 Kotlin 侧不一致的分组与计数。
 */
interface RulesStore {
  data: RulesPageDto | null
  ready: boolean
  error: string | null
  load: () => Promise<void>
  refresh: () => Promise<void>
  toggle: (id: number, enabled: boolean) => Promise<boolean>
  remove: (id: number) => Promise<boolean>
  clearToday: () => Promise<boolean>
  refreshPermissions: () => Promise<void>
  /** 编辑页初值与保存：与列表共用同一个桥，不额外维护一份规则缓存 */
  edit: (ruleId: number, packageName?: string) => Promise<RuleEditDto>
  save: (rule: RuleSaveRequestDto) => Promise<RuleSaveResultDto>
}

let inflight: Promise<void> | null = null

export const useRules = create<RulesStore>((set, get) => ({
  data: null,
  ready: false,
  error: null,

  async load() {
    if (get().ready && !get().error) return
    if (inflight) return inflight
    inflight = get().refresh().finally(() => {
      inflight = null
    })
    return inflight
  },

  async refresh() {
    try {
      const result = await bridge.call('rules.page', undefined)
      set({ data: result, ready: true, error: null })
    } catch (error) {
      set({
        ready: true,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  },

  async toggle(id, enabled) {
    const ok = await bridge.call('rules.toggle', { id, enabled })
    if (ok) await get().refresh()
    return ok
  },

  async remove(id) {
    const ok = await bridge.call('rules.delete', { id })
    if (ok) await get().refresh()
    return ok
  },

  async clearToday() {
    const ok = await bridge.call('rules.clearToday', undefined)
    if (ok) await get().refresh()
    return ok
  },

  async refreshPermissions() {
    await bridge.call('rules.permissions.refresh', undefined)
    await get().refresh()
  },

  edit(ruleId, packageName) {
    return bridge.call('rules.edit', { ruleId, packageName })
  },

  save(rule) {
    return bridge.call('rules.save', { rule })
  },
}))
