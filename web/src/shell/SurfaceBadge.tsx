import { useEffect, useRef } from 'react'
import { Icon, isIconName } from '../components/Icon'
import { pauseByUser, resumeCurrent, retryCurrent, useMedia } from '../media/player'
import { useSurface } from '../store/surface'

/**
 * 折叠态浮标（P1 + P2）。
 *
 * 折叠后页面已被卸载，壳恢复正常可用，只在右侧留一个小浮标：
 * - **点击**：恢复页面（未移动即视为点击，与拖动共用指针事件）
 * - **拖动**：任意位置拖动，松手落盘到宿主设置 `surface.badge.pos`
 * - **长按**：停止后台任务并关闭
 *
 * P2 起，如果当前插件有播放会话，浮标同时是**遥控器**：显示曲名与进度，
 * 右侧多两个按钮（播放/暂停、停止）。播放器挂在宿主主文档，所以页面折叠后
 * 声音不断，进度也照样走。
 *
 * 位置以视口右侧/顶部为基准，避免侧栏宽度变化导致浮标漂移；
 * 视口变化时重新夹进可见区域。键盘可达：Enter/Space 恢复，Delete 停止。
 */
const LONG_PRESS_MS = 550
/** 超过该位移才算拖动，否则松手按点击处理 */
const DRAG_THRESHOLD = 4

interface DragState {
  pointerId: number
  startX: number
  startY: number
  baseRight: number
  baseTop: number
  dragging: boolean
  timer: number | null
}

function formatTime(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '--:--'
  const total = Math.round(ms / 1000)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

export function SurfaceBadge() {
  const pluginId = useSurface((s) => s.pluginId)
  const label = useSurface((s) => s.pluginLabel)
  const icon = useSurface((s) => s.pluginIcon)
  const pos = useSurface((s) => s.badgePos)
  const metrics = useSurface((s) => s.metrics)
  const setBadgePos = useSurface((s) => s.setBadgePos)
  const rememberBadge = useSurface((s) => s.rememberBadge)
  const resume = useSurface((s) => s.resume)
  const stop = useSurface((s) => s.stop)

  const mediaPlugin = useMedia((s) => s.pluginId)
  const mediaStatus = useMedia((s) => s.status)
  const mediaTitle = useMedia((s) => s.title)
  const mediaPosition = useMedia((s) => s.positionMs)
  const mediaDuration = useMedia((s) => s.durationMs)
  const mediaError = useMedia((s) => s.error)

  const dragRef = useRef<DragState | null>(null)

  // 视口变化时重新夹位置：浮标不能被挤到屏幕外
  useEffect(() => {
    function onResize() {
      setBadgePos(useSurface.getState().badgePos)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [setBadgePos])

  // 卸载时清掉长按计时器，避免关闭后仍触发一次 stop
  useEffect(() => {
    return () => {
      const state = dragRef.current
      if (state?.timer != null) window.clearTimeout(state.timer)
      dragRef.current = null
    }
  }, [])

  if (!pluginId) return null

  // 只认当前折叠插件的会话：被别的插件抢占时浮标让位（P2 策略 A）
  const hasMedia = mediaPlugin === pluginId && mediaStatus !== 'idle'
  const busy = mediaStatus === 'loading'
  // 出错不等于暂停：状态行要给失败文案，播放键要变成重试。
  // 之前这里只判 idle，error 被当成暂停态照常显示，播放键点下去 restore() 找不到快照、
  // 静默返回——用户看到的是「按了没反应」。
  const failed = hasMedia && mediaStatus === 'error'
  const playing = mediaStatus === 'playing' || busy
  const timeText = hasMedia
    ? mediaDuration != null && mediaDuration > 0
      ? `${formatTime(mediaPosition)} / ${formatTime(mediaDuration)}`
      : formatTime(mediaPosition)
    : ''

  function clearTimer(state: DragState | null) {
    if (state?.timer != null) {
      window.clearTimeout(state.timer)
      state.timer = null
    }
  }

  function onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    // 控制按钮只接点击：落在这里启动拖动，会把点击吃成「未移动 → 恢复页面」
    if ((event.target as HTMLElement).closest('[data-badge-action]')) return
    const state: DragState = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseRight: useSurface.getState().badgePos.right,
      baseTop: useSurface.getState().badgePos.top,
      dragging: false,
      timer: null,
    }
    state.timer = window.setTimeout(() => {
      // 只有原pointerdown没移动才算长按，拖动途中不误触停止
      if (!dragRef.current?.dragging) void stop()
    }, LONG_PRESS_MS)
    dragRef.current = state
    // 指针捕获是"锦上添花"：拖出浮标范围仍要收到 move。合成事件（自动化测试、
    // 某些触控环境）里没有活动指针，这里会抛 NotFoundError，不该让整次拖动作废。
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // 捕获失败就退回普通事件流
    }
  }

  function onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const state = dragRef.current
    if (!state || state.pointerId !== event.pointerId) return
    const dx = event.clientX - state.startX
    const dy = event.clientY - state.startY
    if (!state.dragging) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
      state.dragging = true
      clearTimer(state)
    }
    // 以右侧为基准：向右拖 → right 变小
    setBadgePos({ right: state.baseRight - dx, top: state.baseTop + dy })
  }

  function endDrag(event: React.PointerEvent<HTMLDivElement>) {
    const state = dragRef.current
    if (!state || state.pointerId !== event.pointerId) return
    clearTimer(state)
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (state.dragging) {
      // 位置只在拖动结束时落盘，拖动过程不写设置
      void rememberBadge()
      return
    }
    // 未移动 → 点击恢复；长按已触发时组件已卸载，这里不会再执行
    void resume()
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      void resume()
      return
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      void stop()
    }
  }

  const name = label ?? pluginId
  const iconName = icon && isIconName(icon) ? icon : 'plugin'
  const status = failed
    ? `${name} · 播放失败`
    : hasMedia
      ? `${name} · ${timeText}`
      : metrics.savedMb != null
        ? `已折叠 · 回收 ${metrics.savedMb} MB`
        : '已折叠 · 内存已清理'
  const detail = failed
    ? (mediaError ?? '播放失败')
    : metrics.baselineMb != null && metrics.afterCollapseMb != null
      ? `内存 ${metrics.baselineMb} → ${metrics.afterCollapseMb} MB`
      : ''
  const hint = failed
    ? '点击恢复 · 重试键重新播放'
    : hasMedia
      ? '点击恢复 · 长按或停止键关闭'
      : '点击恢复 · 长按停止'

  return (
    <div
      className={`lb-surface-badge${hasMedia ? ' lb-surface-badge--media' : ''}${failed ? ' lb-surface-badge--error' : ''}`}
      style={{ right: pos.right, top: pos.top }}
      role="button"
      tabIndex={0}
      aria-label={`${name}：沉浸式页面已折叠${failed ? '，播放失败' : hasMedia ? `，正在播放 ${mediaTitle ?? ''}` : ''}，点击恢复，长按停止`}
      title={[detail, hint].filter(Boolean).join(' · ')}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={onKeyDown}
    >
      <span className="lb-surface-badge-icon">
        <Icon name={iconName} size={16} />
      </span>
      <span className="lb-surface-badge-text">
        <span className="lb-surface-badge-name">{hasMedia ? (mediaTitle ?? name) : name}</span>
        <span className="lb-surface-badge-status">{status}</span>
      </span>
      {hasMedia ? (
        <span className="lb-surface-badge-actions" data-badge-action="">
          <button
            type="button"
            className={`lb-surface-badge-btn${failed ? ' lb-surface-badge-btn--retry' : ''}`}
            data-badge-action=""
            disabled={busy}
            aria-label={failed ? '重试播放' : playing ? '暂停播放' : '继续播放'}
            title={failed ? '重试' : playing ? '暂停' : '播放'}
            onClick={() => {
              if (failed) {
                // 失败态没有挂起快照，走 retry 用同一份请求重新加载；错误已写进 store
                void retryCurrent().catch(() => {})
                return
              }
              if (playing) pauseByUser()
              else void resumeCurrent()
            }}
          >
            <Icon name={failed ? 'refresh' : playing ? 'player-pause' : 'player-play'} size={15} />
          </button>
          <button
            type="button"
            className="lb-surface-badge-btn"
            data-badge-action=""
            aria-label="停止播放并关闭"
            title="停止并关闭"
            onClick={() => void stop()}
          >
            <Icon name="player-stop" size={15} />
          </button>
        </span>
      ) : null}
    </div>
  )
}
