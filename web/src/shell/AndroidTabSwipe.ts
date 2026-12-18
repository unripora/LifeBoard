/** 起手方向锁定的最小位移（CSS px） */
const DIRECTION_SLOP = 12
/** 横向滑动超过多少像素才算一次切页签 */
const SWIPE_X = 56
/** 纵向位移上限：超过视为上下滚动，不切页签 */
const SWIPE_MAX_Y = 48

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
        'input, textarea, select, [contenteditable="true"], .lb-topdeck, .lb-modal',
      )
    ) {
      return
    }
    // 只有内容区响应左右切页签；页签条保留浏览器原生横向滚动，查看被挤出的页签
    if (!target?.closest('.lb-content')) return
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
