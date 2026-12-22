export interface ContainerEvent {
  pluginId: string
  sessionId?: string
  instanceId?: string
  /** 宿主生成且永不复用的会话令牌（多开时用于定向 minimize/close） */
  surfaceId?: string
  /** 最小化事件可带：最小化前抓的页面缩略图 data URL（供浮标收起动画使用） */
  snapshot?: string
  /** openFailed 事件：错误码、文案与是否可重试 */
  code?: string
  message?: string
  retryable?: boolean
}

export function parseContainerEvent(payload: unknown): ContainerEvent | null {
  if (!payload || typeof payload !== 'object') return null
  const { pluginId, instanceId, sessionId, surfaceId, snapshot, code, message, retryable } =
    payload as Record<string, unknown>
  if (typeof pluginId !== 'string' || !pluginId) return null
  if (instanceId !== undefined && typeof instanceId !== 'string') return null
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim())) return null
  if (surfaceId !== undefined && (typeof surfaceId !== 'string' || !surfaceId.trim())) return null
  if (snapshot !== undefined && typeof snapshot !== 'string') return null
  if (code !== undefined && typeof code !== 'string') return null
  if (message !== undefined && typeof message !== 'string') return null
  if (retryable !== undefined && typeof retryable !== 'boolean') return null
  return {
    pluginId,
    instanceId,
    sessionId,
    ...(typeof surfaceId === 'string' && surfaceId ? { surfaceId } : {}),
    ...(typeof snapshot === 'string' && snapshot ? { snapshot } : {}),
    ...(typeof code === 'string' && code ? { code } : {}),
    ...(typeof message === 'string' && message ? { message } : {}),
    ...(typeof retryable === 'boolean' ? { retryable } : {}),
  }
}

interface SurfaceOwner {
  phase: string
  pluginId: string | null
  instanceId: string
  sessionId: string
  surfaceId?: string | null
}

export interface NativeAttempt {
  sessionId: string
  /** 宿主分配的会话令牌（旧宿主可能缺省） */
  surfaceId?: string | null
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
  if (event.surfaceId && owner.surfaceId && event.surfaceId !== owner.surfaceId) return false
  return event.sessionId === undefined ? attempt.kind === 'legacy' : event.sessionId === owner.sessionId
}
