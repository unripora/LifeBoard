import type { CSSProperties } from 'react'
import type { PluginWebPageDto } from '../bridge/types'

export type SurfaceActionKind = 'collapse' | 'close'
export type SurfaceStyleVars = CSSProperties & Record<`--${string}`, string>

export interface SurfaceActionGroup {
  placement: string
  kinds: SurfaceActionKind[]
}

/**
 * 把插件声明的 `surface.effects` / `surface.chrome`（M8）转成宿主样式与按钮分组。
 *
 * 效果只作用于宿主外框（圆角、控件模糊、主题色），不触碰 iframe 内容，
 * 因此不可能用来掩盖未授权注入或清理失败。两个按钮都声明 `hidden` 时仍保留
 * 「关闭」——不能把触屏用户困在页面里（正常 manifest 已在解析期拒绝）。
 */
export function surfaceChromeOf(surface: PluginWebPageDto['surface'] | null | undefined): {
  styleVars: SurfaceStyleVars
  actionGroups: SurfaceActionGroup[]
} {
  const effects = surface?.effects ?? null
  const chrome = surface?.chrome ?? null
  const styleVars: SurfaceStyleVars = {}
  if (typeof effects?.radius === 'number') {
    styleVars['--lb-surface-radius'] = `${effects.radius}px`
  }
  if (typeof effects?.blur === 'number') {
    styleVars['--lb-surface-blur'] = `${effects.blur}px`
  }
  // accent 只接受 #RRGGBB：声明虽已在两端解析期校验，前端仍按值再判一次，
  // 避免把任意字符串塞进 CSS 自定义属性
  if (effects?.accent && /^#[0-9a-f]{6}$/i.test(effects.accent)) {
    styleVars['--lb-surface-accent'] = effects.accent
  }

  const actions: Array<{ kind: SurfaceActionKind; placement: string }> = []
  const collapse = chrome?.collapse ?? 'top-right'
  const close = chrome?.close ?? 'top-right'
  if (collapse !== 'hidden') actions.push({ kind: 'collapse', placement: collapse })
  if (close !== 'hidden') actions.push({ kind: 'close', placement: close })
  if (actions.length === 0) actions.push({ kind: 'close', placement: 'top-right' })

  const actionGroups: SurfaceActionGroup[] = []
  for (const action of actions) {
    const group = actionGroups.find((item) => item.placement === action.placement)
    if (group) group.kinds.push(action.kind)
    else actionGroups.push({ placement: action.placement, kinds: [action.kind] })
  }
  return { styleVars, actionGroups }
}
