/**
 * 触摸拖拽前的意图门：滚动优先。GridStack 默认 touchstart 300ms 即无条件模拟 mousedown，
 * 即使手指未移动；本模块的判定在先移动时立即取消候选，把滚动留给浏览器。
 * 卡身短按约 80ms 便进入原生拖卡（不等待 300ms；也不与落点悬停 300ms 相加）；
 * 起手先动 ≥16px 则是滚动，不拖卡。起手 80ms 只区分按住/滑屏，不是文件夹停留判定。
 */
export const TOUCH_LONG_PRESS_MS = 80
export const TOUCH_MOVE_SLOP_PX = 16

/** 触摸可能作为长按拖动的候选；移动超过死区应立即作废（滚动或页签切换交浏览器） */
export function touchDragShouldCancel(dx: number, dy: number): boolean {
  return Math.abs(dx) >= TOUCH_MOVE_SLOP_PX || Math.abs(dy) >= TOUCH_MOVE_SLOP_PX
}

/** 源卡抓起超时：80ms 很短以迅速跟手，不是落点停留的 0.3s。 */
export function touchLongPressElapsed(elapsedMs: number): boolean {
  return elapsedMs >= TOUCH_LONG_PRESS_MS
}
