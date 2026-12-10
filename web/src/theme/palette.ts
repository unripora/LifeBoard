/**
 * 自定义配色。
 *
 * 用户只选 8 个基础色（核心 5 + 高级 3），其余令牌由这里派生：
 * 文字对比色、容器色、次级文字、边框、图表系列色。
 * 派生规则只在 JS 里做一次，输出成 CSS 变量，避免 canvas 读不到 color-mix。
 */
export type PaletteMode = 'light' | 'dark'

export interface PaletteColors {
  primary: string
  secondary: string
  tertiary: string
  background: string
  surface: string
  onSurface: string
  outline: string
  error: string
}

export interface CustomPalette {
  light: PaletteColors
  dark: PaletteColors
}

export const PALETTE_COLOR_KEYS = [
  'primary',
  'secondary',
  'tertiary',
  'background',
  'surface',
  'onSurface',
  'outline',
  'error',
] as const

export type PaletteColorKey = (typeof PALETTE_COLOR_KEYS)[number]

/** 默认配色（简约 · 多巴胺：白底黑字 + 活力橙），关闭自定义配色时由 theme.css 里的同名取值兜底 */
export const DEFAULT_PALETTE: CustomPalette = {
  light: {
    primary: '#ff6b2c',
    secondary: '#ffd23f',
    tertiary: '#2ed3c6',
    background: '#ffffff',
    surface: '#ffffff',
    onSurface: '#141414',
    outline: '#e8e2dc',
    error: '#d92d20',
  },
  dark: {
    primary: '#ff8a4c',
    secondary: '#ffd75e',
    tertiary: '#4fe3d8',
    background: '#121212',
    surface: '#1c1c1e',
    onSurface: '#f5f5f5',
    outline: '#3a3a3a',
    error: '#ff8a80',
  },
}

type Rgb = { r: number; g: number; b: number }

function parseHex(value: string): Rgb | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim())
  if (!match) return null
  let hex = match[1]
  if (hex.length === 3) hex = hex.split('').map((char) => char + char).join('')
  const number = parseInt(hex, 16)
  return { r: (number >> 16) & 255, g: (number >> 8) & 255, b: number & 255 }
}

function toHex({ r, g, b }: Rgb): string {
  const part = (value: number) => Math.round(Math.max(0, Math.min(255, value))).toString(16).padStart(2, '0')
  return `#${part(r)}${part(g)}${part(b)}`
}

export function isHexColor(value: string): boolean {
  return parseHex(value) !== null
}

export function normalizeHex(value: string): string {
  const rgb = parseHex(value)
  return rgb ? toHex(rgb) : value
}

/** 两色线性混合，weight 是 b 的占比 */
function mix(a: string, b: string, weight: number): string {
  const left = parseHex(a)
  const right = parseHex(b)
  if (!left || !right) return a
  const t = Math.max(0, Math.min(1, weight))
  return toHex({
    r: left.r + (right.r - left.r) * t,
    g: left.g + (right.g - left.g) * t,
    b: left.b + (right.b - left.b) * t,
  })
}

function luminance(color: string): number {
  const rgb = parseHex(color)
  if (!rgb) return 0
  const channel = (value: number) => {
    const v = value / 255
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b)
}

/** 在给定底色上选黑或白文字，保证可读 */
function contrastText(background: string): string {
  return luminance(background) > 0.45 ? '#111111' : '#ffffff'
}

function tokensFor(colors: PaletteColors): Record<string, string> {
  const primaryContainer = mix(colors.primary, colors.surface, 0.82)
  const secondaryContainer = mix(colors.secondary, colors.surface, 0.82)
  const surfaceVariant = mix(colors.onSurface, colors.surface, 0.94)
  const errorContainer = mix(colors.error, colors.surface, 0.82)

  return {
    '--primary': colors.primary,
    '--on-primary': contrastText(colors.primary),
    '--primary-container': primaryContainer,
    '--on-primary-container': contrastText(primaryContainer),
    '--secondary': colors.secondary,
    '--on-secondary': contrastText(colors.secondary),
    '--secondary-container': secondaryContainer,
    '--on-secondary-container': contrastText(secondaryContainer),
    '--tertiary': colors.tertiary,
    '--background': colors.background,
    '--on-background': colors.onSurface,
    '--surface': colors.surface,
    '--on-surface': colors.onSurface,
    '--surface-variant': surfaceVariant,
    '--on-surface-variant': mix(colors.onSurface, colors.surface, 0.35),
    '--outline': colors.outline,
    '--outline-variant': mix(colors.outline, colors.surface, 0.45),
    '--error': colors.error,
    '--on-error': contrastText(colors.error),
    '--error-container': errorContainer,
    '--on-error-container': contrastText(errorContainer),
    '--chart-1': colors.primary,
    '--chart-2': colors.tertiary,
    '--chart-3': colors.secondary,
    '--chart-4': colors.error,
    '--chart-5': mix(colors.primary, colors.tertiary, 0.5),
  }
}

/** 生成完整配色 CSS；注入位置在 theme.css 之后、用户自定义 CSS 之前 */
export function buildPaletteCss(palette: CustomPalette): string {
  const toBlock = (selector: string, colors: PaletteColors) => {
    const entries = Object.entries(tokensFor(colors))
      .map(([key, value]) => `  ${key}: ${value};`)
      .join('\n')
    return `${selector} {\n${entries}\n}`
  }
  return [
    toBlock(':root[data-theme="light"]', palette.light),
    toBlock(':root[data-theme="dark"]', palette.dark),
  ].join('\n\n')
}

function parseColors(value: unknown, fallback: PaletteColors): PaletteColors {
  if (typeof value !== 'object' || value === null) return { ...fallback }
  const record = value as Record<string, unknown>
  const next = { ...fallback }
  for (const key of PALETTE_COLOR_KEYS) {
    const color = record[key]
    if (typeof color === 'string' && isHexColor(color)) {
      next[key] = normalizeHex(color)
    }
  }
  return next
}

/** 从设置里读配色；损坏字段逐项退回默认值，不影响启动 */
export function parseCustomPalette(raw: string | null): CustomPalette {
  if (!raw) return { light: { ...DEFAULT_PALETTE.light }, dark: { ...DEFAULT_PALETTE.dark } }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      light: parseColors(parsed.light, DEFAULT_PALETTE.light),
      dark: parseColors(parsed.dark, DEFAULT_PALETTE.dark),
    }
  } catch {
    return { light: { ...DEFAULT_PALETTE.light }, dark: { ...DEFAULT_PALETTE.dark } }
  }
}

export function serializeCustomPalette(palette: CustomPalette): string {
  return JSON.stringify(palette)
}

/** 逐色比较两套配色是否完全一致；用于判断主题是否「使用中」 */
export function samePalette(a: CustomPalette, b: CustomPalette): boolean {
  return PALETTE_COLOR_KEYS.every(
    (key) => a.light[key] === b.light[key] && a.dark[key] === b.dark[key],
  )
}
