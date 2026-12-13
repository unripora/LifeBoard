import { bridge } from '../bridge'
import { hasDesktopShell } from './desktopSite'
import { hasAndroidShell } from './platform'

/**
 * 独立沉浸容器的启停与关闭事件（阶段 1/2/3/7）。
 *
 * 两端统一走 `bridge.call('surface.container.*')`：桌面壳在
 * [commands.rs](../../../src-tauri/src/commands.rs) 的 `dispatch_surface_container`
 * 转发到 `surface_window`，Android 由 `BridgeContract` 实现。调用层只有一份，
 * 差异只剩「原生窗口怎么创建」。
 *
 * 没有壳（浏览器调试）时 `open` 抛错，调用方据此显示「当前平台不支持」。
 */
export async function openNativeSite(input: {
  pluginId: string
  instanceId: string
  url: string
  /** 页面解析快照；容器用它做皮肤只读校验，缺省表示不注入 */
  resolutionId?: string
}): Promise<void> {
  if (hasAndroidShell() || hasDesktopShell()) {
    await bridge.call('surface.container.open', {
      pluginId: input.pluginId,
      instanceId: input.instanceId,
      url: input.url,
      resolutionId: input.resolutionId,
    })
    return
  }
  throw new Error('当前平台不支持独立沉浸窗口')
}

/** 让宿主关闭当前容器；没有容器时幂等 */
export async function closeNativeSite(): Promise<void> {
  if (!hasAndroidShell() && !hasDesktopShell()) return
  try {
    await bridge.call('surface.container.close', undefined)
  } catch {
    // 老宿主没有这个能力：容器不存在，无需处理
  }
}

/**
 * 折叠时收容器：语义与 Android 一致（收起前台页、保留会话）。
 *
 * 桌面窗口最小化只是隐藏、不销毁，恢复时复用同一窗口继续浏览；
 * 真正关闭走 `closeNativeSite`。
 */
export async function foldNativeSite(): Promise<void> {
  if (!hasAndroidShell() && !hasDesktopShell()) return
  try {
    await bridge.call('surface.container.minimize', undefined)
  } catch {
    await closeNativeSite()
  }
}

/** 订阅「容器已关闭」（用户点关闭/返回键），返回解绑函数 */
export function onNativeSiteClosed(handler: (pluginId: string) => void): () => void {
  return subscribePluginId('surface.container.closed', handler)
}

/** 订阅「容器已最小化」（用户点最小化按钮），返回解绑函数 */
export function onNativeSiteMinimized(handler: (pluginId: string) => void): () => void {
  return subscribePluginId('surface.container.minimized', handler)
}

/** 两个事件载荷形状一致：`{ pluginId }`；解析失败直接忽略 */
function subscribePluginId(event: string, handler: (pluginId: string) => void): () => void {
  return bridge.on(event, (payload) => {
    const pluginId =
      payload && typeof payload === 'object' && 'pluginId' in payload
        ? (payload as { pluginId?: unknown }).pluginId
        : undefined
    if (typeof pluginId === 'string' && pluginId) handler(pluginId)
  })
}
