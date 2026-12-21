import { useEffect, useMemo, useRef, useState } from 'react'
import { TopbarCards } from './TopbarCards'
import { editSessionSnapshot, enterEditDomain, leaveEditDomain, subscribeEditSession } from './editSession'

/** 顶部把手条高度：只剩卡片区间距，不再留白条与收起按钮 */
const HEAD_H = 6
/** 卡片区高度上限，给内容区留出可操作空间 */
const DECK_MAX = 340
/** 起手死区（CSS px）：位移不超过它时不认作下拉/上拉，避免轻微滑动就触发 */
const DRAG_SLOP = 20
/** 松手吸附比例：展开超过该比例保持展开，上拉超过 1-该比例则收起（与 Vaul closeThreshold 同思路） */
const SNAP_RATIO = 0.35
/** 甩动速度阈值（px/ms，向下为正）：达到后按方向吸附，不再只看位移比例 */
const FLING_VELOCITY = 0.45
/** 速度采样窗口：只看松手前这段时间的轨迹，避免把慢拖当甩动 */
const VELOCITY_WINDOW_MS = 100
/** 抽屉只在手机竖屏 / 窄屏生效；宽屏与横屏走左侧竖栏，不显示抽屉 */
const DECK_LAYOUT_QUERY = '(max-width: 639px), (max-width: 839px) and (orientation: portrait)'

interface Sample {
  y: number
  t: number
}

/** 记录最近一段轨迹，超过时间窗口的旧样本丢掉 */
function pushSample(samples: Sample[], touch: Touch) {
  const point = { y: touch.clientY, t: performance.now() }
  samples.push(point)
  while (samples.length > 1 && point.t - samples[0].t > VELOCITY_WINDOW_MS) {
    samples.shift()
  }
}

/** 松手速度（px/ms，向下为正）；手指停住超过采样窗口就按 0 处理 */
function releaseVelocity(samples: Sample[]): number {
  if (samples.length < 2) return 0
  const last = samples[samples.length - 1]
  if (performance.now() - last.t > VELOCITY_WINDOW_MS) return 0
  const first = samples[0]
  const dt = last.t - first.t
  return dt > 0 ? (last.y - first.y) / dt : 0
}

function layoutMatches(): boolean {
  return window.matchMedia(DECK_LAYOUT_QUERY).matches
}

function contentScroller(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.lb-content')
}

/** 触发下拉的区域：内容区里可滚动的页面，排除输入与弹窗 */
function isPullStart(event: TouchEvent): boolean {
  const target = event.target as Element | null
  if (!target?.closest('.lb-content')) return false
  return !target.closest('input, textarea, select, [contenteditable="true"], .lb-modal')
}

/**
 * Android 顶部卡片抽屉。
 *
 * 高度由手指实时决定：内容区在顶部继续下拉时抽屉跟手展开，卡片逐行露出；
 * 展开状态下在抽屉上向上划则跟手收起。松手后按位移比例与甩动速度吸附。
 *
 * 手势分两段：起手先走死区（DRAG_SLOP），确认方向后才跟手且 1:1 响应；
 * 一旦进入拖动就 preventDefault，页面滚动/回弹不会再和抽屉抢手势，
 * 中途反向拉回时高度立刻跟着手指回落。
 */
export function AndroidTopbarSheet({
  open,
  enabled = true,
  onOpen,
  onClose,
}: {
  open: boolean
  /** 仅页签页（首页）允许下拉唤出；子页面为 false，完全不响应手势 */
  enabled?: boolean
  onOpen: () => void
  onClose: () => void
}) {
  const deckRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const [bodyHeight, setBodyHeight] = useState(120)
  // 拖动中的临时高度（px）；null 表示已落位，由 open 决定高度
  const [dragHeight, setDragHeight] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const expandedRef = useRef(HEAD_H + 120)
  const dragHeightRef = useRef<number | null>(null)
  const onOpenRef = useRef(onOpen)
  const onCloseRef = useRef(onClose)
  const enabledRef = useRef(enabled)
  onOpenRef.current = onOpen
  onCloseRef.current = onClose
  enabledRef.current = enabled

  // 移动端编辑态独立于面板网格：点「编辑顶栏」进入，确认后退出；展开时才有可见入口
  const [editing, setEditing] = useState(false)
  // 面板在「编辑布局」时，下拉手势也不能唤出顶栏（包括正在编辑中的半途下拉）；
  // 不只是 header 编辑态锁内容，panel 编辑域同样屏蔽整个顶部卡片抽屉。
  const [, bumpSheetDomain] = useState(0)
  useEffect(() => subscribeEditSession(() => bumpSheetDomain((v) => v + 1)), [])
  const layoutEditing = editSessionSnapshot() !== null
  const toggleEditing = () => {
    if (editing) {
      setEditing(false)
      leaveEditDomain('header')
      return
    }
    if (!enterEditDomain('header')) return
    setEditing(true)
  }
  useEffect(() => {
    if (!open && editing) {
      setEditing(false)
      leaveEditDomain('header')
    }
    return () => undefined
  }, [open, editing])
  useEffect(() => {
    if (layoutEditing && open) onCloseRef.current()
  }, [layoutEditing, open])
  useEffect(() => () => leaveEditDomain('header'), [])

  // 卡片区常驻挂载：收起时也能及时量到真实高度，展开过程无跳变
  const cards = useMemo(
    () => <TopbarCards showEditButton={false} editing={editing} onEditingChange={setEditing} />,
    [editing],
  )

  useEffect(() => {
    const inner = contentRef.current
    if (!inner) return
    const measure = () => {
      const limit = Math.min(Math.round(window.innerHeight * 0.52), DECK_MAX)
      const barHeight = barRef.current?.getBoundingClientRect().height ?? 0
      const next = Math.max(Math.min(inner.scrollHeight + barHeight, limit), 60)
      setBodyHeight(next)
      expandedRef.current = HEAD_H + next
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(inner)
    return () => observer.disconnect()
  }, [])

  // 展开时 Esc 收起，锁住内容区滚动，避免滚动与回弹打架
  useEffect(() => {
    if (!open) return
    const root = document.documentElement
    root.classList.add('lb-topdeck-open')
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current()
    }
    // 旋到宽屏 / 横屏布局时抽屉不显示，顺手收起，避免内容区被锁住滚动
    const query = window.matchMedia(DECK_LAYOUT_QUERY)
    const onLayoutChange = () => {
      if (!query.matches) onCloseRef.current()
    }
    query.addEventListener('change', onLayoutChange)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      root.classList.remove('lb-topdeck-open')
      window.removeEventListener('keydown', onKeyDown)
      query.removeEventListener('change', onLayoutChange)
    }
  }, [open])

  // 收起态：内容区滚到顶部后继续下拉，抽屉实时跟手展开
  useEffect(() => {
    if (open) return
    /** pending：等方向确认；pull：已进入跟手；pass：交给页面滚动或横向切页签 */
    let phase: 'idle' | 'pending' | 'pull' | 'pass' = 'idle'
    let startX = 0
    let startY = 0
    let anchorY = 0
    const samples: Sample[] = []

    const settle = (allowOpen: boolean) => {
      if (phase !== 'pull') {
        phase = 'idle'
        samples.length = 0
        return
      }
      const finalHeight = dragHeightRef.current ?? 0
      const velocity = releaseVelocity(samples)
      phase = 'idle'
      samples.length = 0
      dragHeightRef.current = null
      setDragHeight(null)
      setDragging(false)
      if (!allowOpen) return
      const expanded = expandedRef.current
      const shouldOpen =
        finalHeight >= expanded * SNAP_RATIO || velocity >= FLING_VELOCITY
      if (shouldOpen) onOpenRef.current()
    }

    const onTouchStart = (event: TouchEvent) => {
      phase = 'idle'
      if (!enabledRef.current || !layoutMatches() || event.touches.length !== 1 || editSessionSnapshot() !== null) return
      if (!isPullStart(event)) return
      const scroller = contentScroller()
      if (!scroller || scroller.scrollTop > 0) return
      const touch = event.touches[0]
      startX = touch.clientX
      startY = touch.clientY
      samples.length = 0
      pushSample(samples, touch)
      phase = 'pending'
    }

    const onTouchMove = (event: TouchEvent) => {
      if (phase === 'idle' || phase === 'pass') return
      // 面板正在编辑（或编辑接管）时，哪怕是已经 pending/pull 中的下拉也立刻作废，不能打开顶栏
      if (editSessionSnapshot() !== null) {
        settle(false)
        return
      }
      if (event.touches.length !== 1) {
        settle(false)
        return
      }
      const touch = event.touches[0]
      if (phase === 'pending') {
        const dx = touch.clientX - startX
        const dy = touch.clientY - startY
        // 起手死区：位移不够时既不跟手，也不拦截页面滚动
        if (Math.max(Math.abs(dx), Math.abs(dy)) < DRAG_SLOP) return
        // 横向为主 → 交给切页签；向上 → 交给页面滚动
        if (Math.abs(dx) > Math.abs(dy) || dy < 0) {
          phase = 'pass'
          return
        }
        // 确认下拉：以当前手指位置重新锚定，越过死区时高度从 0 平滑开始
        phase = 'pull'
        anchorY = touch.clientY
        dragHeightRef.current = 0
        samples.length = 0
        pushSample(samples, touch)
        setDragging(true)
        setDragHeight(0)
        if (event.cancelable) event.preventDefault()
        return
      }
      // phase === 'pull'：1:1 跟手，反向拉回也立即回落
      if (event.cancelable) event.preventDefault()
      pushSample(samples, touch)
      const next = Math.max(
        0,
        Math.min(touch.clientY - anchorY, expandedRef.current),
      )
      dragHeightRef.current = next
      setDragHeight(next)
    }

    const onTouchEnd = () => settle(true)
    const onTouchCancel = () => settle(false)

    // capture + 非 passive：抢在页面滚动前接管手势，进入拖动后能 preventDefault
    window.addEventListener('touchstart', onTouchStart, { passive: true, capture: true })
    window.addEventListener('touchmove', onTouchMove, { passive: false, capture: true })
    window.addEventListener('touchend', onTouchEnd, { passive: true, capture: true })
    window.addEventListener('touchcancel', onTouchCancel, { passive: true, capture: true })
    return () => {
      window.removeEventListener('touchstart', onTouchStart, true)
      window.removeEventListener('touchmove', onTouchMove, true)
      window.removeEventListener('touchend', onTouchEnd, true)
      window.removeEventListener('touchcancel', onTouchCancel, true)
      dragHeightRef.current = null
    }
  }, [open])

  // 展开态：在抽屉或抽屉下方的任意区域向上划，都能实时跟手收起
  useEffect(() => {
    if (!open) return
    const deck = deckRef.current
    if (!deck) return
    /** pending：等方向确认；pull：已进入跟手；pass：交给卡片区滚动 */
    let phase: 'idle' | 'pending' | 'pull' | 'pass' = 'idle'
    let startX = 0
    let startY = 0
    let anchorY = 0
    let startHeight = 0
    let startedInBody = false
    const samples: Sample[] = []

    const settle = (allowClose: boolean) => {
      if (phase !== 'pull') {
        phase = 'idle'
        samples.length = 0
        return
      }
      const finalHeight = dragHeightRef.current ?? expandedRef.current
      const velocity = releaseVelocity(samples)
      phase = 'idle'
      samples.length = 0
      dragHeightRef.current = null
      setDragHeight(null)
      setDragging(false)
      if (!allowClose) return
      const expanded = expandedRef.current
      const shouldClose =
        finalHeight <= expanded * (1 - SNAP_RATIO) || velocity <= -FLING_VELOCITY
      if (shouldClose) onCloseRef.current()
    }

    const onTouchStart = (event: TouchEvent) => {
      phase = 'idle'
      if (!enabledRef.current || !layoutMatches() || event.touches.length !== 1 || editSessionSnapshot() !== null) return
      const touch = event.touches[0]
      startX = touch.clientX
      startY = touch.clientY
      startedInBody = Boolean(
        (event.target as Element | null)?.closest('.lb-topdeck-body'),
      )
      samples.length = 0
      pushSample(samples, touch)
      phase = 'pending'
    }

    const onTouchMove = (event: TouchEvent) => {
      if (phase === 'idle' || phase === 'pass') return
      if (event.touches.length !== 1) {
        settle(false)
        return
      }
      const touch = event.touches[0]
      const body = bodyRef.current
      if (phase === 'pending') {
        // 卡片区内容还没滚到顶：先让原生滚动处理，起点跟着手指重置，
        // 滚到顶后继续上滑即可顺滑接上收起手势
        if (startedInBody && body && body.scrollTop > 0) {
          startX = touch.clientX
          startY = touch.clientY
          samples.length = 0
          pushSample(samples, touch)
          return
        }
        const dx = touch.clientX - startX
        const dy = touch.clientY - startY
        if (Math.max(Math.abs(dx), Math.abs(dy)) < DRAG_SLOP) return
        if (Math.abs(dx) > Math.abs(dy) || dy > 0) {
          phase = 'pass'
          return
        }
        phase = 'pull'
        anchorY = touch.clientY
        startHeight = deck.getBoundingClientRect().height || expandedRef.current
        dragHeightRef.current = startHeight
        samples.length = 0
        pushSample(samples, touch)
        setDragging(true)
        setDragHeight(startHeight)
        if (event.cancelable) event.preventDefault()
        return
      }
      // phase === 'pull'
      if (event.cancelable) event.preventDefault()
      pushSample(samples, touch)
      const next = Math.max(
        0,
        Math.min(startHeight + (touch.clientY - anchorY), expandedRef.current),
      )
      dragHeightRef.current = next
      setDragHeight(next)
    }

    const onTouchEnd = () => settle(true)
    const onTouchCancel = () => settle(false)

    // 必须挂在 window 上并捕获：抽屉下方的遮罩区域不属于 deck，挂在 deck 上划不动
    window.addEventListener('touchstart', onTouchStart, { passive: true, capture: true })
    window.addEventListener('touchmove', onTouchMove, { passive: false, capture: true })
    window.addEventListener('touchend', onTouchEnd, { passive: true, capture: true })
    window.addEventListener('touchcancel', onTouchCancel, { passive: true, capture: true })
    return () => {
      window.removeEventListener('touchstart', onTouchStart, true)
      window.removeEventListener('touchmove', onTouchMove, true)
      window.removeEventListener('touchend', onTouchEnd, true)
      window.removeEventListener('touchcancel', onTouchCancel, true)
      dragHeightRef.current = null
    }
  }, [open])

  // 收起时让抽屉内容不可聚焦（高度为 0，仍保持挂载以便测量）
  useEffect(() => {
    const deck = deckRef.current
    if (!deck) return
    if (open) deck.removeAttribute('inert')
    else deck.setAttribute('inert', '')
  }, [open])

  const expandedHeight = HEAD_H + bodyHeight
  const height = dragHeight ?? (open ? expandedHeight : 0)

  return (
    <div
      ref={deckRef}
      className={dragging ? 'lb-topdeck lb-topdeck-dragging' : 'lb-topdeck'}
      data-open={open ? 'true' : 'false'}
      aria-hidden={height <= 0 ? true : undefined}
      style={{ height: `${height}px` }}
    >
      <div className="lb-topdeck-head" aria-hidden="true" />
      <div ref={bodyRef} className="lb-topdeck-body" style={{ height: `${bodyHeight}px` }}>
        <div
          ref={barRef}
          className="lb-topdeck-bar"
          onTouchStart={(event) => {
            // 工具栏上的按钮/滚动交给它们自己，不启动下拉/收起抽屉手势
            event.stopPropagation()
          }}
        >
          <span className="lb-topdeck-title">顶部卡片</span>
          {open && (
            <button
              type="button"
              className={`lb-btn lb-btn-mini lb-topdeck-edit${editing ? ' lb-topdeck-edit--active' : ''}`}
              aria-label={editing ? '完成编辑顶栏卡片' : '编辑顶栏卡片'}
              aria-pressed={editing}
              onClick={toggleEditing}
            onPointerDown={(event) => event.stopPropagation()}
            >
              {editing ? '完成' : '编辑顶栏'}
            </button>
          )}
        </div>
        <div ref={contentRef} className="lb-topdeck-inner">
          {cards}
        </div>
      </div>
    </div>
  )
}
