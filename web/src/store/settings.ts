import { create } from 'zustand'
import { bridge } from '../bridge'

/**
 * 设置页「数据采集」子页的状态（M5d）。
 *
 * 周期选项的标签由 Kotlin 侧给出（`RefreshInterval` 自带），这里只做缓存，
 * 不在前端复制一份中英文对照——两端各写一份必然会漂移。
 *
 * 写入采用乐观更新：点击立刻高亮，失败再回滚并给出提示。
 */
interface SettingsStore {
  /** RefreshInterval 枚举名 */
  interval: string
  supportsAutoRefresh: boolean
  options: { name: string; label: string }[]
  captureAvailable: boolean
  pauseOnScreenOff: boolean
  loading: boolean
  message: string | null
  load: () => Promise<void>
  setInterval: (interval: string) => Promise<void>
  setPauseOnScreenOff: (value: boolean) => Promise<void>
  dismissMessage: () => void
}

export const useSettingsExtras = create<SettingsStore>((set, get) => ({
  interval: 'OFF',
  supportsAutoRefresh: false,
  options: [],
  captureAvailable: false,
  pauseOnScreenOff: true,
  loading: false,
  message: null,

  async load() {
    set({ loading: true })
    try {
      const [collection, capture] = await Promise.all([
        bridge.call('settings.collection', undefined),
        bridge.call('settings.capture', undefined),
      ])
      set({
        interval: collection.interval,
        supportsAutoRefresh: collection.supportsAutoRefresh,
        options: collection.options,
        captureAvailable: capture.available,
        pauseOnScreenOff: capture.pauseOnScreenOff,
        loading: false,
      })
    } catch {
      set({ loading: false, message: '读取采集设置失败' })
    }
  },

  async setInterval(interval) {
    if (!get().supportsAutoRefresh) return
    const previous = get().interval
    set({ interval })
    try {
      const ok = await bridge.call('settings.collection.set', { interval })
      if (!ok) set({ interval: previous, message: '这个刷新周期不被支持' })
    } catch {
      set({ interval: previous, message: '保存刷新周期失败' })
    }
  },

  async setPauseOnScreenOff(value) {
    if (!get().captureAvailable) return
    const previous = get().pauseOnScreenOff
    set({ pauseOnScreenOff: value })
    try {
      const ok = await bridge.call('settings.capture.set', { pauseOnScreenOff: value })
      if (!ok) set({ pauseOnScreenOff: previous, message: '当前平台不支持修改这一项' })
    } catch {
      set({ pauseOnScreenOff: previous, message: '保存灭屏设置失败' })
    }
  },

  dismissMessage() {
    set({ message: null })
  },
}))
