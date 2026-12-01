import { create } from 'zustand'
import { bridge } from '../bridge'
import type { ColorPaletteName, ThemeMode } from '../bridge/types'

/**
 * 外观偏好（对应 Kotlin 侧 `AppearanceState`）。
 *
 * 键名与 Kotlin 侧一致（`theme_mode` / `color_palette`），值存枚举名，
 * 所以两端读写同一份配置，升级后不会丢用户偏好。
 */
const KEY_MODE = 'theme_mode'
const KEY_PALETTE = 'color_palette'

const MODES: ThemeMode[] = ['SYSTEM', 'LIGHT', 'DARK']
const PALETTES: ColorPaletteName[] = ['STARRY_NIGHT', 'WATER_LILIES', 'SUNRISE']

function asMode(value: string | null): ThemeMode {
  return MODES.includes(value as ThemeMode) ? (value as ThemeMode) : 'SYSTEM'
}

function asPalette(value: string | null): ColorPaletteName {
  return PALETTES.includes(value as ColorPaletteName) ? (value as ColorPaletteName) : 'WATER_LILIES'
}

/** 把偏好写到 `<html>` 的 data 属性上，CSS 变量据此取值 */
export function applyAppearance(mode: ThemeMode, palette: ColorPaletteName): void {
  const root = document.documentElement
  const dark =
    mode === 'DARK' ||
    (mode === 'SYSTEM' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  root.dataset.theme = dark ? 'dark' : 'light'
  root.dataset.palette = palette
}

interface AppearanceStore {
  mode: ThemeMode
  palette: ColorPaletteName
  /** 读完（无论成败）即为 true：失败时按默认外观渲染，不让依赖方一直等 */
  ready: boolean
  /** 最近一次读 / 写外观偏好失败的原因；设置页据此提示 */
  error: string | null
  load: () => Promise<void>
  setMode: (mode: ThemeMode) => void
  setPalette: (palette: ColorPaletteName) => void
  clearError: () => void
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const useAppearance = create<AppearanceStore>((set, get) => ({
  mode: 'SYSTEM',
  palette: 'WATER_LILIES',
  ready: false,
  error: null,

  async load() {
    try {
      const [mode, palette] = await Promise.all([
        bridge.call('settings.get', { key: KEY_MODE }),
        bridge.call('settings.get', { key: KEY_PALETTE }),
      ])
      set({ mode: asMode(mode), palette: asPalette(palette), ready: true, error: null })
    } catch (error) {
      // 读失败：保留默认外观并标记就绪，错误交给设置页展示
      set({ ready: true, error: `读取外观偏好失败：${errorText(error)}` })
    }
    applyAppearance(get().mode, get().palette)
  },

  setMode(mode) {
    const previous = get().mode
    set({ mode, error: null })
    applyAppearance(mode, get().palette)
    bridge.call('settings.set', { key: KEY_MODE, value: mode }).catch((error: unknown) => {
      // 写失败回滚界面；若用户已又点了别的选项则不覆盖其最新选择
      if (get().mode === mode) {
        set({ mode: previous })
        applyAppearance(previous, get().palette)
      }
      set({ error: `保存明暗模式失败：${errorText(error)}` })
    })
  },

  setPalette(palette) {
    const previous = get().palette
    set({ palette, error: null })
    applyAppearance(get().mode, palette)
    bridge.call('settings.set', { key: KEY_PALETTE, value: palette }).catch((error: unknown) => {
      if (get().palette === palette) {
        set({ palette: previous })
        applyAppearance(get().mode, previous)
      }
      set({ error: `保存色系失败：${errorText(error)}` })
    })
  },

  clearError() {
    set({ error: null })
  },
}))
