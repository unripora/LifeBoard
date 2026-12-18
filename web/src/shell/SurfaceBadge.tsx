import { useEffect, useRef, useState } from 'react'
import { Icon } from '../components/Icon'
import { pauseByUser, resumeCurrent, retryCurrent, useMedia } from '../media/player'
import { usePlugins } from '../store/plugins'
import { useSurface } from '../store/surface'
import { resolveSurfaceIdentity } from './surfaceIdentity'

/**
 * 折叠态浮标（P1 + P2 + 方块态）。
 *
 * 折叠后页面已被卸载，壳恢复正常可用，边缘留一枚**圆角小方块**：
 * - **手机**：点方块展开为长条（标题/进度/遥控），再点长条回到沉浸式
 * - **桌面**：鼠标移到方块上自动展开长条，移开收回；点击回到沉浸式
 * - **拖动**：方块可沿屏幕拖动，松手落盘到 `surface.badge.pos`
 * - **长按**：停止后台任务并关闭
 *
 * P2 起，如果当前插件有播放会话，长条同时是**遥控器**：显示曲名与进度，
 * 右侧多两个按钮（播放/暂停、停止）。播放器挂在宿主主文档，所以页面折叠后
 * 声音不断，进度也照样走。
 *
 * 位置以视口右侧/顶部为基准，避免侧栏宽度变化导致浮标漂移；
 * 视口变化时重新夹进可见区域。键盘可达：Enter/Space 恢复，Delete 停止。
 */
const LONG_PRESS_MS = 550
/** 超过该位移才算拖动，否则松手按点击处理 */
const DRAG_THRESHOLD = 4
/** 指针离开后稍等一下再收起，避免擦边移动时闪动 */
const HOVER_LEAVE_MS = 180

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
  // 折叠/恢复替身卡动画期间由替身卡接管画面，浮标先隐藏（动画结束再露出）
  const morphing = useSurface((s) => s.morph != null)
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

  // 插件列表里的名称与 logo 是浮标的权威来源：入口没有带 meta（例如从节点里的
  // 按钮进入）时也能显示成和插件列表一致，而不是退化成通用插件图标。
  const pluginPage = usePlugins((s) => s.page)
  const loadPlugins = usePlugins((s) => s.load)
  useEffect(() => {
    if (pluginId && !pluginPage) void loadPlugins()
  }, [pluginId, pluginPage, loadPlugins])

  const dragRef = useRef<DragState | null>(null)

  // 方块 / 长条两态：桌面靠悬停自动展开，触屏靠点击切换
  const [expanded, setExpanded] = useState(false)
  const [hoverCapable] = useState(
    () =>
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(hover: hover) and (pointer: fine)').matches,
  )
  const hoverTimer = useRef<number | null>(null)

  // 换了折叠的插件就回到方块态，免得上一个插件的展开态被继承
  useEffect(() => {
    setExpanded(false)
  }, [pluginId])

  // 视口变化时重新夹位置：浮标不能被挤到屏幕外
  useEffect(() => {
    function onResize() {
      setBadgePos(useSurface.getState().badgePos)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [setBadgePos])

  // 卸载时清掉长按计时器与悬停收起计时器，避免关闭后仍触发一次 stop / setState
  useEffect(() => {
    return () => {
      const state = dragRef.current
      if (state?.timer != null) window.clearTimeout(state.timer)
      if (hoverTimer.current != null) window.clearTimeout(hoverTimer.current)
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
    // 未移动 → 点击：桌面（可悬停）直接恢复；触屏先展开成长条，再点才恢复
    if (hoverCapable || expanded) {
      void resume()
      return
    }
    setExpanded(true)
  }

  function onPointerEnter() {
    if (!hoverCapable) return
    if (hoverTimer.current != null) {
      window.clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    }
    setExpanded(true)
  }

  function onPointerLeave() {
    if (!hoverCapable) return
    if (hoverTimer.current != null) window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = null
      setExpanded(false)
    }, HOVER_LEAVE_MS)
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

  const { name, logo, iconName, initial } = resolveSurfaceIdentity(
    pluginPage,
    pluginId,
    label,
    icon,
  )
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
      : hoverCapable || expanded
        ? '点击恢复 · 长按停止'
        : '点击展开 · 长按停止'

  return (
    <div
      className={`lb-surface-badge ${expanded ? 'lb-surface-badge--expanded' : 'lb-surface-badge--collapsed'}${
        hasMedia ? ' lb-surface-badge--media' : ''
      }${failed ? ' lb-surface-badge--error' : ''}${morphing ? ' lb-surface-badge--morphing' : ''}`}
      style={{ right: pos.right, top: pos.top }}
      role="button"
      tabIndex={0}
      aria-label={`${name}：沉浸式页面已折叠${failed ? '，播放失败' : hasMedia ? `，正在播放 ${mediaTitle ?? ''}` : ''}，点击${hoverCapable || expanded ? '恢复' : '展开'}，长按停止`}
      title={[detail, hint].filter(Boolean).join(' · ')}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onKeyDown={onKeyDown}
    >
      <span className="lb-surface-badge-icon">
        {logo ? (
          <img className="lb-surface-badge-logo" src={logo} alt="" />
        ) : iconName ? (
          <Icon name={iconName} size={expanded ? 16 : 22} />
        ) : (
          <span className="lb-surface-badge-initial" aria-hidden="true">
            {initial}
          </span>
        )}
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
