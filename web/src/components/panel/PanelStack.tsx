/**
 * 网格叠放卡堆：非编辑态在同一张网格卡（叠的基础卡）所在的格子里渲染所有同尺寸叠卡。
 *
 * 叠放不是独立页面/独立视图：这是网格普通卡片的内容替代渲染。
 * - 顶卡完整（cards[0]），后续卡在右后方露出窄边/阴影（近似，不要求精确 1/7）；
 * - Pointer Events 左右滑动手势 + ‹ › 按钮 + ArrowLeft/ArrowRight，循环翻页；
 * - 起点在按钮/输入/链接等交互元素内不启动滑动；纵向手势留给卡内滚动；
 * - prefers-reduced-motion 关过渡。
 * - 卡片内容仍是 `PanelCardItem`，数据与点击交互与普通网格卡相同。
 */
import { useEffect, useRef, useState } from 'react'
import { PanelCardItem } from './PanelCardItem'
import { cycleDeckIndex, deckSlideDirection } from './deckMath'

const STACK_VISIBLE_DEPTH = 5

export function PanelStack({ tabId, cards }: { tabId: string; cards: readonly string[] }) {
  const total = cards.length
  const [index, setIndex] = useState(0)
  const safeIndex = ((index % Math.max(1, total)) + Math.max(1, total)) % Math.max(1, total)
  const indexRef = useRef(index)
  indexRef.current = index
  const reduced = usePrefersReducedMotion()

  useEffect(() => {
    if (total > 0 && index >= total) {
      indexRef.current = 0
      setIndex(0)
    }
  }, [index, total])

  useEffect(() => {
    // 成员顺序变了（另一张卡被拖进来成为顶卡）：从新顶卡看起
    indexRef.current = 0
    setIndex(0)
  }, [cards[0]])

  const go = (delta: number) => {
    if (total <= 1 || delta === 0) return
    const next = cycleDeckIndex(indexRef.current, delta, total)
    indexRef.current = next
    setIndex(next)
  }

  const drag = useRef<{ pointerId: number; x: number; y: number; t0: number; axis: 'none' | 'x' | 'y' } | null>(null)

  function interactiveTarget(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null
    if (!el || typeof el.closest !== 'function') return false
    return !!el.closest(
      "button, a, input, select, textarea, label, [role='button'], [contenteditable='true'], .lb-no-drag, .lb-deck-no-swipe",
    )
  }

  function onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (total <= 1 || interactiveTarget(event.target)) return
    drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, t0: performance.now(), axis: 'none' }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // 老 WebView：没有捕获也能靠冒泡收到 up/cancel
    }
  }

  function onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const state = drag.current
    if (!state || state.pointerId !== event.pointerId || state.axis !== 'none') return
    const dx = event.clientX - state.x
    const dy = event.clientY - state.y
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return
    state.axis = Math.abs(dx) > Math.abs(dy) * 1.15 ? 'x' : 'y'
  }

  function finish(event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) {
    const state = drag.current
    if (!state || state.pointerId !== event.pointerId) return
    drag.current = null
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // ignore
    }
    if (cancelled || state.axis !== 'x') return
    const dir = deckSlideDirection(
      event.clientX - state.x,
      event.clientY - state.y,
      Math.max(1, performance.now() - state.t0),
    )
    if (dir === 'left') go(1)
    else if (dir === 'right') go(-1)
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (total <= 1) return
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      go(-1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      go(1)
    }
  }

  if (total <= 1) return null

  const layers: number[] = []
  const depth = Math.min(total, STACK_VISIBLE_DEPTH)
  for (let step = 0; step < depth; step += 1) layers.push((safeIndex + step) % total)

  return (
    <div className={`lb-stack-card${reduced ? ' lb-stack-card--reduced' : ''}`} aria-label={`叠放卡片，共 ${total} 张`}>
      <div
        className="lb-stack-card-stage"
        tabIndex={0}
        role="group"
        aria-roledescription="叠放卡片"
        aria-label={`叠放卡片 ${safeIndex + 1}/${total}`}
        data-stack-index={safeIndex}
        data-stack-total={total}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => finish(event, false)}
        onPointerCancel={(event) => finish(event, true)}
        onKeyDown={onKeyDown}
      >
        {layers.map((cardIndex, layer) => {
          const cardId = cards[cardIndex]
          return (
            <div
              key={cardId}
              className="lb-stack-layer"
              data-stack-depth={layer}
              data-stack-card={cardId}
              data-stack-card-index={cardIndex}
              aria-hidden={layer > 0}
              style={{ zIndex: total - layer }}
            >
              <div className="lb-stack-layer-inner">
                <PanelCardItem cardId={cardId} tabId={tabId} deck />
              </div>
            </div>
          )
        })}
      </div>
      <div className="lb-stack-controls" role="group" aria-label="叠放翻页">
        <button type="button" className="lb-btn lb-btn-ghost lb-deck-btn" aria-label="上一张卡片" onClick={() => go(-1)}>
          ‹
        </button>
        <span className="lb-stack-count" aria-live="polite">
          {safeIndex + 1} / {total}
        </span>
        <button type="button" className="lb-btn lb-btn-ghost lb-deck-btn" aria-label="下一张卡片" onClick={() => go(1)}>
          ›
        </button>
      </div>
    </div>
  )
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setReduced(mq.matches)
    update()
    const listener = (event: MediaQueryListEvent) => setReduced(event.matches)
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', listener)
    return () => {
      if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', listener)
    }
  }, [])
  return reduced
}
