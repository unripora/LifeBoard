import type { CSSProperties } from 'react'
import { ICON_GLYPHS, ICON_NAMES, type IconName as GlyphIconName } from './iconGlyphs'
import { TABLER_ICONS } from './iconLibrary'

/** 内置图标名：手写 glyph + Tabler 扩充图标 */
export type IconName = GlyphIconName | keyof typeof TABLER_ICONS

/** 判断一个字符串是否是宿主内置图标名 */
export function isIconName(value: string): value is IconName {
  return (
    (ICON_NAMES as readonly string[]).includes(value) ||
    Object.prototype.hasOwnProperty.call(TABLER_ICONS, value)
  )
}

/**
 * 内置图标。
 *
 * 优先匹配 Tabler 扩充图标，其次用手写 glyph（含 logo / 窗口按钮等）；
 * 未知图标名回退到 `dot`，避免插件返回脏名字时出现空白。
 * 颜色统一由 `currentColor` 跟随外层文字色或用户 CSS。
 */
export function Icon({
  name,
  size = 16,
  className,
  label,
}: {
  name: IconName
  size?: number
  className?: string
  /** 传了就作为可访问名称；不传则视为装饰图标 */
  label?: string
}) {
  const classes = className ? `lb-icon ${className}` : 'lb-icon'

  if (Object.prototype.hasOwnProperty.call(TABLER_ICONS, name)) {
    const Glyph = TABLER_ICONS[name as keyof typeof TABLER_ICONS]
    return (
      <Glyph
        size={size}
        stroke={1.8}
        className={classes}
        role={label ? 'img' : undefined}
        aria-label={label}
        aria-hidden={label ? undefined : true}
      />
    )
  }

  const glyph = ICON_GLYPHS[name as GlyphIconName] ?? ICON_GLYPHS.dot
  return (
    <svg
      className={classes}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={glyph.filled ? 'currentColor' : 'none'}
      stroke={glyph.filled ? 'none' : 'currentColor'}
      strokeWidth={glyph.strokeWidth ?? 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      <path d={glyph.d} />
    </svg>
  )
}

/**
 * 渲染一个图标引用。
 *
 * - `builtin:<name>`：内置图标；
 * - `data:image/svg+xml;base64,...`：用户导入的 SVG，用 mask 渲染成单色，
 *   不注入 HTML，脚本不会执行；
 * - 空值：交给调用方回退首字。
 */
export function IconRefView({
  value,
  size = 18,
  className,
}: {
  value: string | null | undefined
  size?: number
  className?: string
}) {
  if (!value) return null
  if (value.startsWith('builtin:')) {
    const name = value.slice('builtin:'.length)
    return (
      <Icon
        name={isIconName(name) ? name : 'dot'}
        size={size}
        className={className}
      />
    )
  }
  if (value.startsWith('data:image/svg+xml;base64,')) {
    const style = {
      width: size,
      height: size,
      WebkitMaskImage: `url("${value}")`,
      maskImage: `url("${value}")`,
    } as CSSProperties
    return (
      <span
        className={className ? `lb-icon-mask ${className}` : 'lb-icon-mask'}
        style={style}
        aria-hidden="true"
      />
    )
  }
  return <Icon name="dot" size={size} className={className} />
}
