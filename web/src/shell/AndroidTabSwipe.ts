/** 起手方向锁定的最小位移（CSS px） */
const DIRECTION_SLOP = 12
/** 横向滑动超过多少像素才算一次切页签 */
const SWIPE_X = 56
/** 纵向位移上限：超过视为上下滚动，不切页签 */
const SWIPE_MAX_Y = 48

/** 目标是否位于可横向滚动条内（如页签条、卡片横滑区）；这些区域手势应归滚动 */
function startsInHorizontalScroller(target: Element): boolean {
  let element: Element | null = target
  while (element && !element.classList.contains('lb-content')) {
    const style = getComputedStyle(element)
    if (
      (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
      element.scrollWidth > element.clientWidth + 1
    ) {
      return true
    }
    element = element.parentElement
  }
  return false
}

/**
 * 手机端左右滑动切换页签。
 *
 * 第一次超过死区时锁定方向：横向才接管，纵向交给页面滚动；
 * 输入框、弹窗与卡片抽屉内不响应。只在传入的页签路径列表内切换，
 * 一次手势最多切一页，到首尾不循环。
 */
export function attachTabSwipe(
  getPaths: () => string[],
  getCurrent: () => string,
  onSwitch: (path: string) => void,
): () => void {
  let startX: number | null = null
  let startY = 0
  let axis: 'h' | 'v' | null = null

  const onTouchStart = (event: TouchEvent) => {
    startX = null
    axis = null
    if (event.touches.length !== 1) return
    const target = event.target as Element | null
    if (
      target?.closest(
        'input, textarea, select, [contenteditable="true"], .lb-topdeck, .lb-modal, .lb-gs-editing, .lb-stack-card, .lb-panel-toolbar',
      )
    ) {
      return
    }
    // 顶栏钉住编辑时整块内容不响应（含改变后的页签）；此检查会拦截页签左右滑，直到完成
    if (document.querySelector('.lb-shell[data-header-editing="true"]')) return
    // 只有内容区响应左右切页签；页签条保留浏览器原生横向滚动，查看被挤出的页签
    if (!target?.closest('.lb-content')) return
    // 内容里的横向可滚动条（页签条、横滑卡片）优先归自己滚动，不能触发外层切页签
    if (startsInHorizontalScroller(target)) return
    startX = event.touches[0].clientX
    startY = event.touches[0].clientY
  }

  const onTouchMove = (event: TouchEvent) => {
    if (startX == null) return
    if (event.touches.length !== 1) {
      startX = null
      return
    }
    const touch = event.touches[0]
    const dx = touch.clientX - startX
    const dy = touch.clientY - startY
    // 方向锁：第一次超过死区时定方向，之后不再改判
    if (axis === null) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < DIRECTION_SLOP) return
      axis = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v'
    }
    if (axis !== 'h') return
    if (Math.abs(dy) > Math.max(SWIPE_MAX_Y, Math.abs(dx) * 0.6)) {
      startX = null
      return
    }
    if (Math.abs(dx) < SWIPE_X) return
    startX = null
    const paths = getPaths()
    const current = getCurrent()
    const index = paths.indexOf(current)
    // 仅在页签页内生效：插件详情等子页面不触发切页签
    if (index < 0 || paths.length < 2) return
    const next = index + (dx < 0 ? 1 : -1)
    if (next < 0 || next >= paths.length) return
    onSwitch(paths[next])
  }

  const reset = () => {
    startX = null
    axis = null
  }

  window.addEventListener('touchstart', onTouchStart, { passive: true })
  window.addEventListener('touchmove', onTouchMove, { passive: true })
  window.addEventListener('touchend', reset, { passive: true })
  window.addEventListener('touchcancel', reset, { passive: true })
  return () => {
    window.removeEventListener('touchstart', onTouchStart)
    window.removeEventListener('touchmove', onTouchMove)
    window.removeEventListener('touchend', reset)
    window.removeEventListener('touchcancel', reset)
  }
}

/**
 * 手机端顶部页签条横向拖动滚动。
 *
 * 不依赖浏览器对窄滚动条的原生横向平移（在部分 WebView 上与页面手势/系统边缘手势抢事件，
 * 用户划不动）；这里显式接管页签条内的横向拖动并写入 `scrollLeft`，松手按速度惯性滚动。
 * 仅接管横向手势：未拖动时点击照常切页签，拖过之后吞掉那次 click 免得误切。
 */
export function attachTabBarDrag(): () => void {
  const list = document.querySelector<HTMLElement>('.lb-navlist')
  if (!list) return () => undefined

  let touching = false
  let axis: 'h' | 'v' | null = null
  let startX = 0
  let startY = 0
  let startScroll = 0
  let moved = false
  let lastX = 0
  let lastTime = 0
  let velocity = 0
  let momentum = 0
  let swallowUntil = 0

  const stopMomentum = () => {
    if (momentum) cancelAnimationFrame(momentum)
    momentum = 0
  }

  const onStart = (event: TouchEvent) => {
    if (event.touches.length !== 1) return
    stopMomentum()
    const touch = event.touches[0]
    touching = true
    axis = null
    moved = false
    startX = lastX = touch.clientX
    startY = touch.clientY
    startScroll = list.scrollLeft
    lastTime = performance.now()
    velocity = 0
  }

  const onMove = (event: TouchEvent) => {
    if (!touching) return
    if (event.touches.length !== 1) {
      touching = false
      return
    }
    const touch = event.touches[0]
    const dx = touch.clientX - startX
    const dy = touch.clientY - startY
    if (axis === null) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < DIRECTION_SLOP) return
      axis = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v'
    }
    if (axis !== 'h') return
    if (event.cancelable) event.preventDefault()
    moved = true
    list.scrollLeft = startScroll - dx
    const now = performance.now()
    const dt = now - lastTime
    if (dt > 0) velocity = (touch.clientX - lastX) / dt
    lastX = touch.clientX
    lastTime = now
  }

  const onEnd = () => {
    if (!touching) return
    touching = false
    if (moved) {
      swallowUntil = performance.now() + 220
      const initial = -velocity * 16
      if (Math.abs(initial) > 1.2) {
        let speed = initial
        let previous = performance.now()
        const step = (now: number) => {
          const dt = Math.min(now - previous, 32)
          previous = now
          list.scrollLeft += speed * (dt / 16)
          speed *= 0.94
          if (Math.abs(speed) < 0.4) {
            momentum = 0
            return
          }
          momentum = requestAnimationFrame(step)
        }
        momentum = requestAnimationFrame(step)
      }
    }
    axis = null
  }

  // 拖动结束后浏览器可能补发一次 click，吞掉避免误切页签
  const onClickCapture = (event: Event) => {
    if (performance.now() < swallowUntil) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  list.addEventListener('touchstart', onStart, { passive: true })
  list.addEventListener('touchmove', onMove, { passive: false })
  list.addEventListener('touchend', onEnd, { passive: true })
  list.addEventListener('touchcancel', onEnd, { passive: true })
  list.addEventListener('click', onClickCapture, true)
  return () => {
    stopMomentum()
    list.removeEventListener('touchstart', onStart)
    list.removeEventListener('touchmove', onMove)
    list.removeEventListener('touchend', onEnd)
    list.removeEventListener('touchcancel', onEnd)
    list.removeEventListener('click', onClickCapture, true)
  }
}
