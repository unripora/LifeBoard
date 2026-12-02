import { useEffect, useMemo, useState } from 'react'
import { useAppearance } from '../store/appearance'

/**
 * 图表颜色令牌。
 *
 * canvas 读不到 CSS 变量，ECharts 只认具体颜色字符串，所以统一在这里
 * 从 `:root` 读当前主题的变量，再交给各图表的 option 构建函数。
 * 主题或色系变化时 hook 返回新对象，下游 `useMemo` 重建 option，
 * EChart 现有的 `setOption` 会把新颜色刷到画布上。
 */
export interface ChartTokens {
  /** 系列色板，对应 --chart-1 … --chart-5 */
  series: string[]
  /** 次要文字 / 坐标轴文字 */
  text: string
  /** 主文字 */
  strong: string
  /** 网格线与轴线 */
  grid: string
  /** 次级表面（环形底槽等） */
  surfaceVariant: string
  /** 空态提示文字 */
  empty: string
}

const SERIES_VARS = ['--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5']

/** 令牌缺失时的兜底色板，与旧版写死的配色一致 */
const FALLBACK_SERIES = ['#4f8cff', '#f2a350', '#66c2a5', '#e06c75', '#a37acc']

function cssVar(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

/** 读取当前主题下的图表颜色；只在 render 期由 hook 调用 */
export function readChartTokens(): ChartTokens {
  return {
    series: SERIES_VARS.map((name, index) => cssVar(name, FALLBACK_SERIES[index])),
    text: cssVar('--on-surface-variant', '#888'),
    strong: cssVar('--on-surface', '#222'),
    grid: cssVar('--outline-variant', '#ddd'),
    surfaceVariant: cssVar('--surface-variant', '#eee'),
    empty: cssVar('--on-surface-variant', '#888'),
  }
}

/**
 * 给十六进制颜色加透明度。
 *
 * ECharts 的 visualMap / areaStyle 需要半透明色，直接拼 `color-mix()` 或
 * `rgba(var(--x))` 在 canvas 里都不成立，只能在 JS 侧算。
 */
export function withAlpha(color: string, alpha: number): string {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim())
  if (!match) return color
  const value = parseInt(match[1], 16)
  const r = (value >> 16) & 255
  const g = (value >> 8) & 255
  const b = value & 255
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

/** 系统深色偏好：系统主题切换时 App 只改 DOM，图表要自己订阅才会重绘 */
function useSystemDark(): boolean {
  const [dark, setDark] = useState(
    () => window.matchMedia('(prefers-color-scheme: dark)').matches,
  )

  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => setDark(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  return dark
}

export function useChartTokens(): ChartTokens {
  const mode = useAppearance((s) => s.mode)
  const customPalette = useAppearance((s) => s.customPalette)
  const paletteEnabled = useAppearance((s) => s.customPaletteEnabled)
  const customCss = useAppearance((s) => s.customCss)
  const systemDark = useSystemDark()
  const dark = mode === 'DARK' || (mode === 'SYSTEM' && systemDark)
  // 明暗、配色、自定义 CSS 任一变化都可能改变最终令牌，都要重读
  return useMemo(
    () => readChartTokens(),
    [customPalette, paletteEnabled, dark, customCss],
  )
}
