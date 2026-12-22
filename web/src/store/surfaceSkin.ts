import { bridge } from '../bridge'
import type { SurfaceSkinClearDto, SurfaceSkinSetDto } from '../bridge/types'
import { messageOf } from './surfaceRuntime'
import type { SkinGate } from './surfaceTypes'

/**
 * 读取当前快照是否已有皮肤授权。
 *
 * 返回 `null` 表示宿主没有这个能力（老宿主）：此时不阻止流程，
 * 交给 `surface.skin.set` 返回安全的 inactive，避免前端自行放行。
 */
export async function readSkinGranted(
  pluginId: string,
  resolutionId: string,
): Promise<boolean | null> {
  try {
    const status = await bridge.call('surface.skin.auth.status', { pluginId, resolutionId })
    return Boolean(status.granted)
  } catch {
    return null
  }
}

/** 皮肤门写入补丁：由 store 适配到自己的状态 */

export interface SkinResultPatch {
  resolutionId?: string | null
  skinGate?: SkinGate
  skinReason?: string | null
  /** 本次生效后清掉旧的授权弹层 */
  clearPrompt?: boolean
}

/**
 * 调用原生 set，并按返回状态更新皮肤门；清理失败时保持 blocked。
 * `ticket`/`currentTicket` 用于丢弃已作废的进入流程结果。
 */
export async function applySkinGate(args: {
  ticket: number
  currentTicket: () => number
  resolutionId: string
  hasSkin: boolean
  onResult: (patch: SkinResultPatch) => void
}): Promise<void> {
  const { ticket, currentTicket, resolutionId, hasSkin, onResult } = args
  let result: SurfaceSkinSetDto
  try {
    result = await bridge.call('surface.skin.set', { resolutionId })
  } catch (error) {
    if (ticket !== currentTicket()) return
    // 老宿主/未接入该能力的端：声明了皮肤也不能阻断页面——宿主没有注入能力，
    // 也就不可能存在需要清理的旧注册；按普通页面安全打开。
    if (hasSkin && messageOf(error).startsWith('METHOD_NOT_FOUND')) {
      onResult({
        resolutionId: null,
        skinGate: 'inactive',
        skinReason: '当前宿主不支持皮肤注入，已按普通页面打开',
      })
      return
    }
    // 其余失败无法确认清理：没有皮肤声明时直接导航；声明了皮肤则安全失败
    onResult({
      resolutionId: null,
      skinGate: hasSkin ? 'blocked' : 'inactive',
      skinReason: hasSkin ? messageOf(error) : null,
    })
    return
  }
  if (ticket !== currentTicket()) {
    // 本次进入流程已作废：注册不能留给下一次
    void bridge.call('surface.skin.clear', { resolutionId }).catch(() => {})
    return
  }
  if (result.state === 'cleanup-pending') {
    onResult({ resolutionId, skinGate: 'cleanup-pending', skinReason: result.reason ?? null })
    try {
      const clear: SurfaceSkinClearDto = await bridge.call('surface.skin.clear', { resolutionId })
      if (ticket !== currentTicket()) return
      onResult(
        clear.safeToNavigate
          ? { skinGate: 'inactive', skinReason: result.reason ?? null }
          : { skinGate: 'blocked', skinReason: clear.reason ?? '皮肤清理未确认' },
      )
    } catch (error) {
      if (ticket !== currentTicket()) return
      onResult({ skinGate: 'blocked', skinReason: messageOf(error) })
    }
    return
  }
  const gate: SkinGate =
    result.state === 'active' ? 'active' : result.safeToNavigate ? 'inactive' : 'blocked'
  onResult({ resolutionId, skinGate: gate, skinReason: result.reason ?? null, clearPrompt: true })
}
