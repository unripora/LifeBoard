/** 网格编辑：在「编辑布局」里把卡片拖到另一张同尺寸卡身上叠放；其余方向由 GridStack 换位。 */

/** GridStack 的受控 widget：网格的卡片格。 */
import { createContext, useContext, useEffect, useRef } from 'react'
import { useGridStack } from 'gridstack/dist/react'
import { PanelStack } from './PanelStack'
import { PanelCardItem } from './PanelCardItem'
import { PanelStackContext } from './panelContext'
import type { PanelStackMemberView } from './panelContext'

/**
 * 编辑态的选中态：点击卡片选中，操作条固定在页面底部。操作条不放进网格单元，
 * 是为了让卡片在编辑态保持与非编辑态完全相同的高度，预览效果才与实际显示一致。
 */
export const PanelSelectionContext = createContext<{
  editing: boolean
  selectedId: string | null
  select: (cardId: string) => void
}>({ editing: false, selectedId: null, select: () => undefined })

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
    const t = e.target as Element | null
    if (t?.closest('button, a, input, select, textarea, .lb-stack-controls')) return
    cancelHold()
    const id = e.pointerId
    const timer = window.setTimeout(() => { cancelHold(); stackContext.openStack?.(cardId) }, 550)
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
  return null
}

/**
 * 编辑态监听 GridStack 的 dragstart / dragstop。不替换它的触摸/鼠标或移动逻辑：
 * 长按起手、跟手、实时让位都由 GridStack 原生完成，dragstop 仍带松手时的指针坐标。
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
