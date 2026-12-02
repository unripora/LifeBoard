import { DEFAULT_PALETTE, parseCustomPalette, type CustomPalette } from './palette'
import { CUSTOM_CSS_MAX } from './themePack'

/**
 * 用户保存的主题。
 *
 * 一条主题包含一整份自定义 CSS 与当时的配色快照（8 色 × 明暗 + 开关），
 * 切换主题等价于把两者一起换掉。是否存在「当前使用中的主题」不单独存状态，
 * 而是由「CSS 与配色都与主题一致」推导，手动改动后自然不再高亮。
 */
export const MAX_SAVED_THEMES = 30

/** 主题库所有 CSS 的总长度上限，避免设置存储被撑爆 */
export const MAX_TOTAL_THEME_CSS = 1_000_000

const NAME_MAX = 40

export interface SavedTheme {
  id: string
  name: string
  css: string
  /** 保存时「使用自定义配色」是否开启 */
  paletteEnabled: boolean
  /** 保存时的配色快照 */
  palette: CustomPalette
  updatedAt: number
}

function clonePalette(palette: CustomPalette): CustomPalette {
  return { light: { ...palette.light }, dark: { ...palette.dark } }
}

export function normalizeThemeName(value: string): string {
  return value.trim().slice(0, NAME_MAX)
}

export function newThemeId(): string {
  return `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function asTheme(value: unknown): SavedTheme | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || !record.id) return null
  if (typeof record.name !== 'string' || !record.name.trim()) return null
  if (typeof record.css !== 'string' || record.css.length > CUSTOM_CSS_MAX) return null
  // 旧版本主题只存了 CSS，没有配色字段：按「未开启自定义配色」处理
  const palette =
    record.palette === undefined
      ? clonePalette(DEFAULT_PALETTE)
      : parseCustomPalette(JSON.stringify(record.palette))
  return {
    id: record.id,
    name: normalizeThemeName(record.name),
    css: record.css,
    paletteEnabled: record.paletteEnabled === true,
    palette,
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : Date.now(),
  }
}

/** 从设置里读出主题库；损坏的条目直接丢弃，不影响启动 */
export function parseSavedThemes(raw: string | null): SavedTheme[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(asTheme)
      .filter((theme): theme is SavedTheme => theme !== null)
      .slice(0, MAX_SAVED_THEMES)
  } catch {
    return []
  }
}

export function serializeSavedThemes(themes: SavedTheme[]): string {
  return JSON.stringify(themes)
}
