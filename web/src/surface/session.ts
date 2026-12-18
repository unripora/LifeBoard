export interface ContainerEvent {
  pluginId: string
  sessionId?: string
  instanceId?: string
  /** 最小化事件可带：最小化前抓的页面缩略图 data URL（供浮标收起动画使用） */
  snapshot?: string
}

export function parseContainerEvent(payload: unknown): ContainerEvent | null {
  if (!payload || typeof payload !== 'object') return null
  const { pluginId, instanceId, sessionId, snapshot } = payload as Record<string, unknown>
  if (typeof pluginId !== 'string' || !pluginId) return null
  if (instanceId !== undefined && typeof instanceId !== 'string') return null
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim())) return null
  if (snapshot !== undefined && typeof snapshot !== 'string') return null
  return {
    pluginId,
    instanceId,
    sessionId,
    ...(typeof snapshot === 'string' && snapshot ? { snapshot } : {}),
  }
}

interface SurfaceOwner {
  phase: string
  pluginId: string | null
  instanceId: string
  sessionId: string
}

export interface NativeAttempt {
  sessionId: string
  kind: 'pending' | 'legacy' | 'standalone' | 'embedded'
}

/** 打开确认前只接收带编号的事件。旧版无编号兼容仅限已确认的独立窗口。 */
export function ownsContainerEvent(
  owner: SurfaceOwner,
  attempt: NativeAttempt | null,
  event: ContainerEvent,
): boolean {
  if (owner.phase !== 'foreground' || attempt?.sessionId !== owner.sessionId) return false
  if (event.pluginId !== owner.pluginId) return false
  if (event.instanceId !== undefined && event.instanceId !== owner.instanceId) return false
  return event.sessionId === undefined ? attempt.kind === 'legacy' : event.sessionId === owner.sessionId
}
