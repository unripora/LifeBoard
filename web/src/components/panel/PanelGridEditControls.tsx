/** 网格编辑：在「编辑布局」里把卡片拖到另一张同尺寸卡身上叠放；其余方向由 GridStack 换位。 */

/** GridStack 的受控 widget：网格的卡片格。 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef } from 'react'
import { useGridStack } from 'gridstack/dist/react'
import { PanelStack } from './PanelStack'
import { PanelCardItem } from './PanelCardItem'
import { PanelStackContext } from './panelContext'
import type { PanelStackMemberView } from './panelContext'
import { TOUCH_LONG_PRESS_MS, TOUCH_MOVE_SLOP_PX, touchDragShouldCancel } from './panelGridTouch'

/**
 * 编辑态的选中态：点击卡片选中，操作条固定在页面底部。操作条不放进网格单元，
 * 是为了让卡片在编辑态保持与非编辑态完全相同的高度，预览效果才与实际显示一致。
 */
export const PanelSelectionContext = createContext<{
  editing: boolean
  selectedId: string | null
  select: (cardId: string) => void
}>({ editing: false, selectedId: null, select: () => undefined })

/** 已叠组（锚点卡）长按命中后通知面板弹小菜单；它本身不进入管理弹窗，由「编辑卡片组」项再进入。 */
export const PanelStackMenuContext = createContext<{
  openMenu: (stackId: string, x: number, y: number) => void
} | null>(null)

/**
 * GridStack 的受控 widget：
 * - 普通卡：卡片本体；
 * - 叠放的锚点（baseCardId）：渲染整叠 `PanelStack`（顶卡完整、后卡右后方露边，左右滑循环）；
 * - 非锚点成员不出独立的网格卡（两种模式一致），只在锚点格的 PanelStack 层里呈现，避免进入编辑后
 *   「叠组预览 + 外面重复遗留下的成员卡」；成员不会删除，可长按叠组管理或拆散后恢复独立。
 *   锚点两种模式都显示整叠。
 */
export function PanelCardWidget({ cardId, tabId }: { cardId?: unknown; tabId?: unknown }) {
  const { selectedId, select, editing } = useContext(PanelSelectionContext)
  const stackContext = useContext(PanelStackContext)
  const stackMenu = useContext(PanelStackMenuContext)
  if (typeof cardId !== 'string' || typeof tabId !== 'string') return null
  const stack: PanelStackMemberView | undefined = stackContext?.members.get(cardId)
  // 编辑态也按现有卡堆渲染顶卡/后层（与完成后的效果一致），并允许长按该组管理成员。
  // 编辑态长按已叠锚点：不合起手指也打开成员管理（移动超过8px即为移动组/拖卡，不弹窗）。
  const holdRef = useRef<{ timer: number; x: number; y: number; pointerId: number } | null>(null)
  const cancelHold = () => {
    if (holdRef.current) { window.clearTimeout(holdRef.current.timer); holdRef.current = null }
  }
  const onStackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!editing || !isStackAnchor || !stack || !stackContext?.openStack) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    e.stopPropagation()
    const t = e.target as Element | null
    if (t?.closest('button, a, input, select, textarea, .lb-stack-controls')) return
    cancelHold()
    const id = e.pointerId
    // 锚点的原生 mousedown 可能使卡内可滚动层重排，指针一进入滚动条/网格拖动就被视作 leave，
    // 在长按期间捕获指针（只捕获到该元素，不拦 GridStack 拖卡），保证按住不动的整个手势计时不被 pointerleave 截断。
    try { (e.currentTarget as HTMLElement).setPointerCapture?.(id) } catch {}
    const startedAt = performance.now()
    const timer = window.setTimeout(() => {
      cancelHold()
      // 起手呼出长按菜单只用于「按住不动」。长时间按住锚点的上半区域时，触摸适配可能在
      // 80ms 后已把锚点当普通卡给原生拖起，即使还没移动（armed / touch-dragging 出现），
      // 此时不能弹菜单；仅当抬起前确实始终未拖起才弹。还要保证真正等够了550ms。
      // lb-gs-touch-dragging/armed 只表示已进入触摸起手准备（80ms 给原生可控），此时手指仍可按住不动；
      // 真正的拖动是 GridStack 的 ui-draggable-dragging / grid-stack-dragging。这样长按不动出菜单，
      // 长按后位移真正拖起时由原生 draggable 类阻止菜单，同时动画/点击不被误取消。
      const moving = !!document.querySelector('.ui-draggable-dragging, .lb-gs-editing.grid-stack-dragging')
      if (performance.now() - startedAt < 545) return
      if (moving || !stack) return
      if (stackMenu?.openMenu) {
        const rect = (e.currentTarget as HTMLElement | null)?.getBoundingClientRect()
        stackMenu.openMenu(stack.stackId, rect ? rect.left + rect.width / 2 : e.clientX, rect ? rect.bottom : e.clientY)
      } else {
        stackContext.openStack?.(cardId)
      }
    }, 550)
    holdRef.current = { timer, x: e.clientX, y: e.clientY, pointerId: id }
  }
  const onStackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const h = holdRef.current
    if (h && (h.pointerId !== e.pointerId || Math.hypot(e.clientX - h.x, e.clientY - h.y) > 8)) cancelHold()
  }
  const isStackAnchor = !!stack && stack.primaryCardId === cardId && stack.cards.length > 1
  // 两种模式都只有锚点承载整叠；即使短时间收到非锚点空壳也不渲染重复卡。
  const isHiddenStackMember = !!stack && stack.primaryCardId !== cardId
  return (
    <div
      className={`lb-gsitem${selectedId === cardId ? ' lb-gsitem-selected' : ''}${isStackAnchor ? ' lb-gsitem-stack' : ''}${isHiddenStackMember ? ' lb-gsitem-stack-member' : ''}`}
      data-stack-member={stack?.stackId}
      data-gs-card-id={cardId}
      onPointerDown={onStackPointerDown}
      onPointerMove={onStackPointerMove}
      onPointerUp={cancelHold}
      onPointerCancel={cancelHold}
      onPointerLeave={cancelHold}
      aria-hidden={isHiddenStackMember || undefined}
      // 编辑态点击只做选择：拦下卡片内部按钮，避免调布局时误触发签到等动作
      onClickCapture={(event) => {
        if (!editing) return
        event.preventDefault()
        event.stopPropagation()
        select(cardId)
      }}
    >
      {isStackAnchor && stack ? (
        <PanelStack tabId={tabId} cards={stack.cards} />
      ) : isHiddenStackMember ? null : (
        <PanelCardItem cardId={cardId} tabId={tabId} />
      )}
    </div>
  )
}

/**
 * 编辑态手势开关。不把 disableDrag/disableResize 放进 options：选项签名一变，React 包装器
 * 会 updateOptions（`load(children)`）把用户刚拖好的位置覆盖；这里只切换拖拽/缩放手势。
 */
export function GridEditMode({ editing }: { editing: boolean }) {
  const { grid, layoutVersion } = useGridStack()
  useEffect(() => {
    if (!grid) return
    grid.enableMove(editing)
    grid.enableResize(editing)
  }, [grid, layoutVersion, editing])
  // 编辑态类直接切 DOM：若作为 GridStack 的 React className 传入，切换时会整串覆盖，
  // 连带清掉 GridStack 自己维护的 grid-stack-animate / gs-N 类，拖动预览就失去位移动画。
  useLayoutEffect(() => {
    if (!grid) return
    grid.el.classList.toggle('lb-gs-editing', editing)
  }, [grid, layoutVersion, editing])
  return null
}

/**
 * 触摸起手适配：只在真机触摸「按下→抓起」这一段替代 GridStack 硬编码的 300ms/10px 判定。
 * - 按卡身约80ms即可交给 GridStack 自己的 DDDraggable；不加拖动按钮、不再有目标停留/锁定；
 * - 抓起前横向或纵向移动≥16px即取消，让浏览器接管纵向滚屏；
 * - 抓起后 touchmove 阻止滚动并合成 mousemove，让同一个原生拖拽实例实时让位/出叠放预览；
 * - 不修改 engine、不拦截/回滚拖动中的布局；桌面鼠标仍直接走 GridStack 原生鼠路径。
 */
export function PanelGridGestureBridge({ enabled }: { enabled: boolean }) {
  const { grid, layoutVersion } = useGridStack()
  useEffect(() => {
    if (!grid || !enabled) return
    type NativeDrag = { _mouseDown?: (e: MouseEvent) => boolean; dragEls?: HTMLElement[] }
    type Host = HTMLElement & { ddElement?: { ddDraggable?: NativeDrag } }
    type ActiveGesture = { pointerId: number; x0: number; y0: number; x: number; y: number; timer: number | null; drag: boolean; el: Host; itemTarget: HTMLElement }
    let active: ActiveGesture | null = null
    const root = grid.el
    const interactive = (target: EventTarget | null): boolean => {
      const t = target as Element | null
      return !!t?.closest?.("button, a, input, select, textarea, label, [role='button'], [contenteditable='true'], .lb-card-edit, .lb-no-drag, .ui-resizable-handle")
    }
    const stop = () => {
      if (!active) return
      if (active.timer !== null) window.clearTimeout(active.timer)
      active.el.classList.remove('lb-gs-press-target')
      active = null
      root.classList.remove('lb-gs-press-pending', 'lb-gs-touch-dragging')
    }
    const beginNativeDrag = (a: ActiveGesture) => {
      if (a.drag) return
      const dd = a.el.ddElement?.ddDraggable
      if (!dd?._mouseDown) { stop(); return }
      a.drag = true
      if (a.timer !== null) window.clearTimeout(a.timer)
      a.timer = null
      // 只触及原生鼠标路径：mousedown 在卡片内容、后续 move/up 到 document（同 DDTouch 模拟器）
      a.itemTarget.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: a.x0, clientY: a.y0 }))
    }
    const setGestureClass = (name: 'lb-gs-press-pending' | 'lb-gs-touch-dragging' | null) => {
      root.classList.remove('lb-gs-press-pending', 'lb-gs-touch-dragging')
      if (name) root.classList.add(name)
    }
    const startNativeAt = (gesture: ActiveGesture) => {
      setGestureClass('lb-gs-touch-dragging')
      beginNativeDrag(gesture)
    }
    const onTouchStartCapture = (e: TouchEvent) => {
      if (e.touches.length !== 1) return
      if (interactive(e.target)) return
      const first = e.touches[0]
      const origin = e.target as Element | null
      const item = (origin && typeof origin.closest === 'function' ? origin.closest('.grid-stack-item') : null) as Host | null
      if (!first || !origin || !item?.ddElement?.ddDraggable?._mouseDown) return
      // 不让 GridStack 原生 DDTouch 用硬编码 300ms/10px 抢走这次触摸：由本适配按真机友好的 80ms/16px 决定起手或滚屏。
      e.stopPropagation()
      const itemTarget = (origin.closest('.grid-stack-item-content') as HTMLElement | null) || item
      const gesture: ActiveGesture = { pointerId: first.identifier, x0: first.clientX, y0: first.clientY, x: first.clientX, y: first.clientY, timer: null, drag: false, el: item, itemTarget }
      active = gesture
      // 卡身：短按抬手不拖，起手移动 ≥16px 则滚屏；约 80ms 交给 GridStack 原生跟手拖动，目标没有停留计时。
      item.classList.add('lb-gs-press-target')
      setGestureClass('lb-gs-press-pending')
      gesture.timer = window.setTimeout(() => {
        if (!active || active !== gesture || gesture.drag) return
        startNativeAt(gesture)
      }, TOUCH_LONG_PRESS_MS)
    }
    const onPointerMoveCapture = (e: PointerEvent) => {
      if (!active || active.drag) return
      const dx = e.clientX - active.x0
      const dy = e.clientY - active.y0
      const absX = Math.abs(dx), absY = Math.abs(dy)
      // 起手阈值放宽到 16px（dnd-kit Delay tolerance 思路，考虑真手指按住时轻微晃动），
      // 超过即取消长按候选交给浏览器滚动；不再要求必须先横向才能拖动。
      if (absX < TOUCH_MOVE_SLOP_PX && absY < TOUCH_MOVE_SLOP_PX) return
      stop()
      setGestureClass(null)
    }
    const onTouchMoveCapture = (e: TouchEvent) => {
      if (!active) return
      const t = Array.from(e.touches).find((x) => x.identifier === active!.pointerId)
      if (!t) return
      if (!active.drag) {
        // 某些 WebView 的 PointerEvent 不完整：touchmove 也兜底检查起手死区，让给浏览器的滚动/页签切换。
        if (touchDragShouldCancel(t.clientX - active.x0, t.clientY - active.y0)) {
          stop()
          setGestureClass(null)
        }
        return
      }
      e.preventDefault()
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: t.clientX, clientY: t.clientY }))
    }
    const finish = (e: TouchEvent) => {
      if (!active) return
      const a = active
      if (!a.drag) { stop(); return }
      e.preventDefault()
      const t = e.changedTouches?.[0]
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window, button: 0, buttons: 0, clientX: t?.clientX ?? a.x0, clientY: t?.clientY ?? a.y0 }))
      stop()
    }
    root.addEventListener('touchstart', onTouchStartCapture, { capture: true, passive: true })
    root.addEventListener('touchmove', onTouchMoveCapture, { capture: true, passive: false })
    root.addEventListener('touchend', finish, { capture: true, passive: false })
    root.addEventListener('touchcancel', finish, { capture: true, passive: false })
    window.addEventListener('pointermove', onPointerMoveCapture, true)
    return () => {
      stop()
      root.removeEventListener('touchstart', onTouchStartCapture, true)
      root.removeEventListener('touchmove', onTouchMoveCapture, true)
      root.removeEventListener('touchend', finish, true)
      root.removeEventListener('touchcancel', finish, true)
      window.removeEventListener('pointermove', onPointerMoveCapture, true)
    }
  }, [grid, layoutVersion, enabled])
  return null
}

/**
 * 编辑态监听 GridStack 的 dragstart / dragstop。不替换它的移动逻辑：左右前后换位照旧由
 * GridStack 自己完成，且它的 dragstop 事件仍带松手时的指针坐标（鼠标或触屏）。
 */
export function GridStackDropBridge({
  enabled,
  onStart,
  onDrop,
}: {
  enabled: boolean
  onStart: (event: Event) => void
  onDrop: (event: Event) => void
}) {
  const { grid, layoutVersion } = useGridStack()
  const fns = useRef({ onStart, onDrop })
  fns.current = { onStart, onDrop }
  useEffect(() => {
    if (!grid || !enabled) return
    const onStartEvent = (event: Event) => fns.current.onStart(event)
    const onStopEvent = (event: Event) => fns.current.onDrop(event)
    grid.on('dragstart', onStartEvent)
    grid.on('dragstop', onStopEvent)
    // GridStack.off(name) 不接 handler：只在仍是我们挂的监听时移除
    return () => {
      const table = (grid as unknown as { _gsEventHandler?: Record<string, unknown> })._gsEventHandler
      if (!table || table.dragstart === onStartEvent) grid.off('dragstart')
      if (!table || table.dragstop === onStopEvent) grid.off('dragstop')
    }
  }, [grid, layoutVersion, enabled])
  return null
}

/** 从 GridStack 的拖拽事件上拿被拖卡 node id */
export function getDraggedCardId(event: Event): string {
  const node = (event as Event & { target?: { gridstackNode?: { id?: string } } }).target?.gridstackNode
  return typeof node?.id === 'string' ? node.id : ''
}
