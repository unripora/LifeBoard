import { create } from 'zustand'
import { bridge } from '../bridge'
import type { ThemeMode } from '../bridge/types'
import {
  buildPaletteCss,
  DEFAULT_PALETTE,
  isHexColor,
  normalizeHex,
  parseCustomPalette,
  serializeCustomPalette,
  type CustomPalette,
  type PaletteColorKey,
  type PaletteMode,
} from '../theme/palette'
import { CUSTOM_CSS_MAX, readPackMeta, readThemeBackup, type ThemeBackup, type ThemePackMeta } from '../theme/themePack'
import {
  MAX_SAVED_THEMES,
  MAX_TOTAL_THEME_CSS,
  newThemeId,
  normalizeThemeName,
  parseSavedThemes,
  serializeSavedThemes,
  type SavedTheme,
} from '../theme/userThemes'

/**
 * 外观偏好。
 *
 * 明暗模式、自定义配色、自定义 CSS、主题库分别存在不同的设置键里；
 * 内置色系已移除，默认配色由 theme.css 的明/暗两块令牌提供。
 */
const KEY_MODE = 'theme_mode'
const KEY_CSS = 'custom_css'
const KEY_PACK = 'theme_pack'
const KEY_BACKUP = 'theme_pack_backup'
const KEY_THEMES = 'custom_themes'
const KEY_PALETTE_ENABLED = 'custom_palette_enabled'
const KEY_CUSTOM_PALETTE = 'custom_palette'

/** 兼容既有引用：长度上限定义在 themePack 里，这里转出 */
export { CUSTOM_CSS_MAX } from '../theme/themePack'

const MODES: ThemeMode[] = ['SYSTEM', 'LIGHT', 'DARK']

function asMode(value: string | null): ThemeMode {
  return MODES.includes(value as ThemeMode) ? (value as ThemeMode) : 'SYSTEM'
}

/** 把明暗写到 `<html>` 上，CSS 变量据此取值 */
export function applyAppearance(mode: ThemeMode): void {
  const dark =
    mode === 'DARK' ||
    (mode === 'SYSTEM' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
}

// 自定义配色独立一个 style 标签，必须排在用户 CSS 之前：
// 这样用户自定义 CSS 里的 --primary 等仍然能覆盖配色。
let paletteStyleEl: HTMLStyleElement | null = null

export function applyCustomPalette(enabled: boolean, palette: CustomPalette): void {
  if (!paletteStyleEl) {
    paletteStyleEl = document.createElement('style')
    paletteStyleEl.id = 'lb-custom-palette'
    const userStyle = document.getElementById('lb-user-css')
    document.head.insertBefore(paletteStyleEl, userStyle ?? null)
  }
  paletteStyleEl.textContent = enabled ? buildPaletteCss(palette) : ''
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
  /** 是否用自定义配色覆盖默认令牌 */
  customPaletteEnabled: boolean
  /** 8 个基础色 × 明暗；其余令牌由 palette.ts 派生 */
  customPalette: CustomPalette
  /** 用户自定义 CSS；空串表示不启用 */
  customCss: string
  /** 当前自定义样式的来源主题包元信息；手动编写 CSS 时也可能为空 */
  themePack: ThemePackMeta | null
  /** 导入主题包前的快照，用于撤销一次导入 */
  themeBackup: ThemeBackup | null
  /** 用户保存的命名主题；切换等价于替换 customCss */
  themes: SavedTheme[]
  /** 读完（无论成败）即为 true：失败时按默认外观渲染，不让依赖方一直等 */
  ready: boolean
  /** 最近一次读 / 写外观偏好失败的原因；设置页据此提示 */
  error: string | null
  load: () => Promise<void>
  setMode: (mode: ThemeMode) => void
  setCustomPaletteEnabled: (enabled: boolean) => void
  setPaletteColor: (mode: PaletteMode, key: PaletteColorKey, value: string) => void
  resetCustomPalette: () => void
  copyLightPaletteToDark: () => void
  setCustomCss: (css: string) => void
  setThemePack: (pack: ThemePackMeta | null) => void
  setThemeBackup: (backup: ThemeBackup | null) => void
  /** 应用一套已保存主题：CSS 与配色一起切换 */
  applySavedTheme: (theme: SavedTheme) => void
  /** 保存当前 CSS 与配色为主题；同名覆盖。返回错误文案，null 表示成功 */
  saveTheme: (name: string) => string | null
  renameTheme: (id: string, name: string) => string | null
  deleteTheme: (id: string) => void
  clearError: () => void
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

// 选项可被连续切换，旧写入失败不能回滚较新的选择（包括 A→B→A）。
let modeWriteSeq = 0
let cssWriteSeq = 0
let packWriteSeq = 0
let backupWriteSeq = 0
let themesWriteSeq = 0
let paletteWriteSeq = 0
let paletteTimer: number | null = null

/** 配色在拖动色盘时会被频繁修改，落盘做 250ms 去抖 */
function schedulePaletteWrite(next: CustomPalette): void {
  const seq = ++paletteWriteSeq
  if (paletteTimer !== null) window.clearTimeout(paletteTimer)
  paletteTimer = window.setTimeout(() => {
    paletteTimer = null
    bridge
      .call('settings.set', { key: KEY_CUSTOM_PALETTE, value: serializeCustomPalette(next) })
      .catch((error: unknown) => {
        if (seq !== paletteWriteSeq) return
        useAppearance.setState({ error: `保存配色失败：${errorText(error)}` })
      })
  }, 250)
}

/** 主题库整体覆盖写入；失败时回滚到上一份列表 */
function commitThemes(next: SavedTheme[], errorMessage: string): void {
  const previous = useAppearance.getState().themes
  const seq = ++themesWriteSeq
  useAppearance.setState({ themes: next, error: null })
  bridge
    .call('settings.set', { key: KEY_THEMES, value: serializeSavedThemes(next) })
    .catch((error: unknown) => {
      if (seq !== themesWriteSeq) return
      useAppearance.setState({ themes: previous, error: `${errorMessage}：${errorText(error)}` })
    })
}

export const useAppearance = create<AppearanceStore>((set, get) => ({
  mode: 'SYSTEM',
  customPaletteEnabled: false,
  customPalette: DEFAULT_PALETTE,
  customCss: '',
  themePack: null,
  themeBackup: null,
  themes: [],
  ready: false,
  error: null,

  async load() {
    try {
      const [mode, css, pack, backup, themes, paletteEnabled, paletteJson] = await Promise.all([
        bridge.call('settings.get', { key: KEY_MODE }),
        bridge.call('settings.get', { key: KEY_CSS }),
        bridge.call('settings.get', { key: KEY_PACK }),
        bridge.call('settings.get', { key: KEY_BACKUP }),
        bridge.call('settings.get', { key: KEY_THEMES }),
        bridge.call('settings.get', { key: KEY_PALETTE_ENABLED }),
        bridge.call('settings.get', { key: KEY_CUSTOM_PALETTE }),
      ])
      set({
        mode: asMode(mode),
        customCss: css ?? '',
        themePack: readPackMeta(pack),
        themeBackup: readThemeBackup(backup),
        themes: parseSavedThemes(themes),
        customPaletteEnabled: paletteEnabled === '1',
        customPalette: parseCustomPalette(paletteJson),
        ready: true,
        error: null,
      })
    } catch (error) {
      // 读失败：保留默认外观并标记就绪，错误交给设置页展示
      set({ ready: true, error: `读取外观偏好失败：${errorText(error)}` })
    }
    applyAppearance(get().mode)
    applyCustomPalette(get().customPaletteEnabled, get().customPalette)
    applyCustomCss(get().customCss)
  },

  setMode(mode) {
    const previous = get().mode
    const seq = ++modeWriteSeq
    set({ mode, error: null })
    applyAppearance(mode)
    bridge.call('settings.set', { key: KEY_MODE, value: mode }).catch((error: unknown) => {
      // 写失败回滚界面；A→B→A 时旧请求晚到，不能把新选择退回去
      if (seq !== modeWriteSeq) return
      if (get().mode === mode) {
        set({ mode: previous })
        applyAppearance(previous)
      }
      set({ error: `保存明暗模式失败：${errorText(error)}` })
    })
  },

  setCustomPaletteEnabled(enabled) {
    const previous = get().customPaletteEnabled
    set({ customPaletteEnabled: enabled, error: null })
    applyCustomPalette(enabled, get().customPalette)
    bridge
      .call('settings.set', { key: KEY_PALETTE_ENABLED, value: enabled ? '1' : '0' })
      .catch((error: unknown) => {
        if (get().customPaletteEnabled !== enabled) return
        set({ customPaletteEnabled: previous })
        applyCustomPalette(previous, get().customPalette)
        set({ error: `保存配色开关失败：${errorText(error)}` })
      })
  },

  setPaletteColor(mode, key, value) {
    if (!isHexColor(value)) return
    const current = get().customPalette
    const next: CustomPalette = {
      ...current,
      [mode]: { ...current[mode], [key]: normalizeHex(value) },
    }
    set({ customPalette: next, error: null })
    if (get().customPaletteEnabled) applyCustomPalette(true, next)
    schedulePaletteWrite(next)
  },

  resetCustomPalette() {
    const next: CustomPalette = {
      light: { ...DEFAULT_PALETTE.light },
      dark: { ...DEFAULT_PALETTE.dark },
    }
    set({ customPalette: next, error: null })
    if (get().customPaletteEnabled) applyCustomPalette(true, next)
    schedulePaletteWrite(next)
  },

  copyLightPaletteToDark() {
    const current = get().customPalette
    const next: CustomPalette = { ...current, dark: { ...current.light } }
    set({ customPalette: next, error: null })
    if (get().customPaletteEnabled) applyCustomPalette(true, next)
    schedulePaletteWrite(next)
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

  applySavedTheme(theme) {
    // 深拷贝：主题列表里的对象不能和运行态共享引用
    const palette: CustomPalette = {
      light: { ...theme.palette.light },
      dark: { ...theme.palette.dark },
    }
    set({ customPaletteEnabled: theme.paletteEnabled, customPalette: palette, error: null })
    applyCustomPalette(theme.paletteEnabled, palette)
    schedulePaletteWrite(palette)
    bridge
      .call('settings.set', { key: KEY_PALETTE_ENABLED, value: theme.paletteEnabled ? '1' : '0' })
      .catch((error: unknown) => {
        if (get().customPaletteEnabled !== theme.paletteEnabled) return
        set({ error: `保存配色开关失败：${errorText(error)}` })
      })
    get().setCustomCss(theme.css)
  },

  saveTheme(name) {
    const css = get().customCss
    const paletteEnabled = get().customPaletteEnabled
    if (!css.trim() && !paletteEnabled) return '当前没有可保存的自定义样式或配色'
    const themeName = normalizeThemeName(name)
    if (!themeName) return '主题名称不能为空'

    const themes = get().themes
    const existing = themes.find((item) => item.name === themeName)
    const palette = get().customPalette
    const nextTheme: SavedTheme = {
      id: existing?.id ?? newThemeId(),
      name: themeName,
      css,
      paletteEnabled,
      palette: { light: { ...palette.light }, dark: { ...palette.dark } },
      updatedAt: Date.now(),
    }
    const next = existing
      ? [nextTheme, ...themes.filter((item) => item.id !== existing.id)]
      : [nextTheme, ...themes]

    if (!existing && next.length > MAX_SAVED_THEMES) {
      return `最多保存 ${MAX_SAVED_THEMES} 套主题`
    }
    const total = next.reduce((sum, item) => sum + item.css.length, 0)
    if (total > MAX_TOTAL_THEME_CSS) {
      return '主题库总大小超出上限，请先删除不用的主题'
    }

    commitThemes(next, '保存主题失败')
    return null
  },

  renameTheme(id, name) {
    const themeName = normalizeThemeName(name)
    if (!themeName) return '主题名称不能为空'
    const themes = get().themes
    if (!themes.some((item) => item.id === id)) return '主题不存在'
    if (themes.some((item) => item.id !== id && item.name === themeName)) {
      return '已有同名主题'
    }
    commitThemes(
      themes.map((item) =>
        item.id === id ? { ...item, name: themeName, updatedAt: Date.now() } : item,
      ),
      '重命名主题失败',
    )
    return null
  },

  deleteTheme(id) {
    commitThemes(
      get().themes.filter((item) => item.id !== id),
      '删除主题失败',
    )
  },

  clearError() {
    set({ error: null })
  },
}))
