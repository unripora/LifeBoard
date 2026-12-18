import { bridge } from '../bridge'
import { hasDesktopShell } from './desktopSite'
import { hasAndroidShell } from './platform'
import { parseContainerEvent, type ContainerEvent } from './session'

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
export interface NativeOpenResult {
  accepted: boolean
  reused?: boolean
  /** 宿主把页面嵌在主窗口里（不再有独立窗口） */
  embedded?: boolean
  /** 宿主分配的会话编号；旧宿主可能缺省 */
  sessionId?: string
}

export async function openNativeSite(input: {
  pluginId: string
  instanceId: string
  url: string
  sessionId: string
  /** 页面解析快照；容器用它做皮肤只读校验，缺省表示不注入 */
  resolutionId?: string
}): Promise<NativeOpenResult> {
  if (hasAndroidShell() || hasDesktopShell()) {
    const result = (await bridge.call('surface.container.open', {
      sessionId: input.sessionId,
      pluginId: input.pluginId,
      instanceId: input.instanceId,
      url: input.url,
      resolutionId: input.resolutionId,
    })) as NativeOpenResult
    if (!result.accepted) throw new Error('宿主未接受打开请求')
    if ((result.embedded || result.sessionId !== undefined) && result.sessionId !== input.sessionId) {
      throw new Error('宿主返回的沉浸页会话不匹配')
    }
    return result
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
export function onNativeSiteClosed(handler: (event: ContainerEvent) => void): () => void {
  return subscribeContainer('surface.container.closed', handler)
}

/** 订阅「容器已最小化」（用户点最小化按钮），返回解绑函数 */
export function onNativeSiteMinimized(handler: (event: ContainerEvent) => void): () => void {
  return subscribeContainer('surface.container.minimized', handler)
}

/** 订阅「沉浸页加载/刷新完成」（宿主上报），返回解绑函数 */
export function onNativeSiteLoaded(handler: (event: ContainerEvent) => void): () => void {
  return subscribeContainer('surface.container.loaded', handler)
}

/** 订阅「用户请求关闭」（宿主在销毁前上报，前端可先同步再关闭） */
export function onNativeSiteCloseRequested(handler: (event: ContainerEvent) => void): () => void {
  return subscribeContainer('surface.container.closeRequested', handler)
}

function subscribeContainer(event: string, handler: (event: ContainerEvent) => void): () => void {
  return bridge.on(event, (payload) => {
    const parsed = parseContainerEvent(payload)
    if (parsed) handler(parsed)
  })
}
