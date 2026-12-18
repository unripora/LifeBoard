import { isIconName, type IconName } from '../components/Icon'
import type { PluginPageDto } from '../bridge/types'

export interface SurfaceIdentity {
  name: string
  logo: string | null
  iconName: IconName | null
  initial: string
}

/**
 * 沉浸页的展示身份：浮标与折叠替身卡共用的口径。
 *
 * 插件列表里的名称与 logo 是权威来源：入口没有带 meta（例如从节点里的按钮进入）时，
 * 也能显示得和插件列表一致，而不是退化成通用图标。
 */
export function resolveSurfaceIdentity(
  pluginPage: PluginPageDto | null | undefined,
  pluginId: string,
  label: string | null,
  icon: string | null,
): SurfaceIdentity {
  const row = pluginPage?.installed.find((item) => item.pluginId === pluginId)
  const name = row?.displayName?.trim() || label || pluginId
  const logo =
    row?.logo?.trim() || (icon && /^(data:image\/|https?:\/\/)/i.test(icon) ? icon : null)
  const iconName = !logo && icon && isIconName(icon) ? icon : null
  const initial = name.trim().slice(0, 1) || '·'
  return { name, logo, iconName, initial }
}
