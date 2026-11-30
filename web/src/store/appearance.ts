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
  ready: boolean
  load: () => Promise<void>
  setMode: (mode: ThemeMode) => void
  setPalette: (palette: ColorPaletteName) => void
}

export const useAppearance = create<AppearanceStore>((set, get) => ({
  mode: 'SYSTEM',
  palette: 'WATER_LILIES',
  ready: false,

  async load() {
    const [mode, palette] = await Promise.all([
      bridge.call('settings.get', { key: KEY_MODE }),
      bridge.call('settings.get', { key: KEY_PALETTE }),
    ])
    set({ mode: asMode(mode), palette: asPalette(palette), ready: true })
    applyAppearance(get().mode, get().palette)
  },

  setMode(mode) {
    set({ mode })
    applyAppearance(mode, get().palette)
    void bridge.call('settings.set', { key: KEY_MODE, value: mode })
  },

  setPalette(palette) {
    set({ palette })
    applyAppearance(get().mode, palette)
    void bridge.call('settings.set', { key: KEY_PALETTE, value: palette })
  },
}))
