import { create } from 'zustand'
import { bridge } from '../bridge'
import type { ColorPaletteName, ThemeMode } from '../bridge/types'
import { CUSTOM_CSS_MAX, readPackMeta, readThemeBackup, type ThemeBackup, type ThemePackMeta } from '../theme/themePack'

/**
 * 外观偏好（对应 Kotlin 侧 `AppearanceState`）。
 *
 * 键名与 Kotlin 侧一致（`theme_mode` / `color_palette`），值存枚举名，
 * 所以两端读写同一份配置，升级后不会丢用户偏好。
 */
const KEY_MODE = 'theme_mode'
const KEY_PALETTE = 'color_palette'
const KEY_CSS = 'custom_css'
const KEY_PACK = 'theme_pack'
const KEY_BACKUP = 'theme_pack_backup'

/** 兼容既有引用：长度上限定义在 themePack 里，这里转出 */
export { CUSTOM_CSS_MAX } from '../theme/themePack'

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

// 用户样式单独占一个 style 标签，追加到 <head> 末尾：
// 加载顺序晚于 theme.css，单类特异度即可覆盖 .lb-* 而不必 !important。
let userStyleEl: HTMLStyleElement | null = null

/** 应用用户自定义 CSS；传空串即清空样式但保留标签位置 */
export function applyCustomCss(css: string): void {
  if (!userStyleEl) {
    userStyleEl = document.createElement('style')
    userStyleEl.id = 'lb-user-css'
    document.head.appendChild(userStyleEl)
  }
  userStyleEl.textContent = css
}

interface AppearanceStore {
  mode: ThemeMode
  palette: ColorPaletteName
  /** 用户自定义 CSS；空串表示不启用 */
  customCss: string
  /** 当前自定义样式的来源主题包元信息；手动编写 CSS 时也可能为空 */
  themePack: ThemePackMeta | null
  /** 导入主题包前的快照，用于撤销一次导入 */
  themeBackup: ThemeBackup | null
  /** 读完（无论成败）即为 true：失败时按默认外观渲染，不让依赖方一直等 */
  ready: boolean
  /** 最近一次读 / 写外观偏好失败的原因；设置页据此提示 */
  error: string | null
  load: () => Promise<void>
  setMode: (mode: ThemeMode) => void
  setPalette: (palette: ColorPaletteName) => void
  setCustomCss: (css: string) => void
  setThemePack: (pack: ThemePackMeta | null) => void
  setThemeBackup: (backup: ThemeBackup | null) => void
  clearError: () => void
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

// 选项可被连续切换，旧写入失败不能回滚较新的选择（包括 A→B→A）。
let modeWriteSeq = 0
let paletteWriteSeq = 0
let cssWriteSeq = 0
let packWriteSeq = 0
let backupWriteSeq = 0

export const useAppearance = create<AppearanceStore>((set, get) => ({
  mode: 'SYSTEM',
  palette: 'WATER_LILIES',
  customCss: '',
  themePack: null,
  themeBackup: null,
  ready: false,
  error: null,

  async load() {
    try {
      const [mode, palette, css, pack, backup] = await Promise.all([
        bridge.call('settings.get', { key: KEY_MODE }),
        bridge.call('settings.get', { key: KEY_PALETTE }),
        bridge.call('settings.get', { key: KEY_CSS }),
        bridge.call('settings.get', { key: KEY_PACK }),
        bridge.call('settings.get', { key: KEY_BACKUP }),
      ])
      set({
        mode: asMode(mode),
        palette: asPalette(palette),
        customCss: css ?? '',
        themePack: readPackMeta(pack),
        themeBackup: readThemeBackup(backup),
        ready: true,
        error: null,
      })
    } catch (error) {
      // 读失败：保留默认外观并标记就绪，错误交给设置页展示
      set({ ready: true, error: `读取外观偏好失败：${errorText(error)}` })
    }
    applyAppearance(get().mode, get().palette)
    applyCustomCss(get().customCss)
  },

  setMode(mode) {
    const previous = get().mode
    const seq = ++modeWriteSeq
    set({ mode, error: null })
    applyAppearance(mode, get().palette)
    bridge.call('settings.set', { key: KEY_MODE, value: mode }).catch((error: unknown) => {
      // 写失败回滚界面；A→B→A 时旧请求晚到，不能把新选择退回去
      if (seq !== modeWriteSeq) return
      if (get().mode === mode) {
        set({ mode: previous })
        applyAppearance(previous, get().palette)
      }
      set({ error: `保存明暗模式失败：${errorText(error)}` })
    })
  },

  setPalette(palette) {
    const previous = get().palette
    const seq = ++paletteWriteSeq
    set({ palette, error: null })
    applyAppearance(get().mode, palette)
    bridge.call('settings.set', { key: KEY_PALETTE, value: palette }).catch((error: unknown) => {
      if (seq !== paletteWriteSeq) return
      if (get().palette === palette) {
        set({ palette: previous })
        applyAppearance(get().mode, previous)
      }
      set({ error: `保存色系失败：${errorText(error)}` })
    })
  },

  setCustomCss(css) {
    const previous = get().customCss
    const seq = ++cssWriteSeq
    // 超长直接截断而不是抛错：编辑器已提前禁用「应用」，这里只兜底
    const next = css.length > CUSTOM_CSS_MAX ? css.slice(0, CUSTOM_CSS_MAX) : css
    set({ customCss: next, error: null })
    applyCustomCss(next)
    bridge.call('settings.set', { key: KEY_CSS, value: next }).catch((error: unknown) => {
      // 写失败回滚界面；连续应用时只认最后一次的结果
      if (seq !== cssWriteSeq) return
      if (get().customCss === next) {
        set({ customCss: previous })
        applyCustomCss(previous)
      }
      set({ error: `保存自定义样式失败：${errorText(error)}` })
    })
  },

  setThemePack(pack) {
    const previous = get().themePack
    const seq = ++packWriteSeq
    set({ themePack: pack, error: null })
    const value = pack ? JSON.stringify(pack) : ''
    bridge.call('settings.set', { key: KEY_PACK, value }).catch((error: unknown) => {
      if (seq !== packWriteSeq) return
      if (get().themePack === pack) set({ themePack: previous })
      set({ error: `保存主题包信息失败：${errorText(error)}` })
    })
  },

  setThemeBackup(backup) {
    const previous = get().themeBackup
    const seq = ++backupWriteSeq
    set({ themeBackup: backup, error: null })
    const value = backup ? JSON.stringify(backup) : ''
    bridge.call('settings.set', { key: KEY_BACKUP, value }).catch((error: unknown) => {
      if (seq !== backupWriteSeq) return
      if (get().themeBackup === backup) set({ themeBackup: previous })
      set({ error: `保存导入快照失败：${errorText(error)}` })
    })
  },

  clearError() {
    set({ error: null })
  },
}))
