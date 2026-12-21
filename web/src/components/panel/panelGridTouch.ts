/**
 * 触摸起手适配（滚动优先）。GridStack 14.1.1 的原生 DDTouch 把长按固定成 300ms，
 * 且起手前总位移超过10px就取消；桌面无头触摸很稳，但真机握持的轻微抖动会让长按吃不上。
 * 这里只负责把按住约80ms的手势交给同一个原生 DDDraggable：先移动≥16px则放弃拖卡，让浏览器滚屏。
 * 一旦拖起，让位、自动滚动、叠放预览、松手落定仍全部走 GridStack，没有任何落点停留计时。
 */
export const TOUCH_LONG_PRESS_MS = 80
export const TOUCH_MOVE_SLOP_PX = 16

/** 触摸可能作为长按拖动的候选；移动超过死区应立即作废（滚动或页签切换交浏览器） */
export function touchDragShouldCancel(dx: number, dy: number): boolean {
  return Math.abs(dx) >= TOUCH_MOVE_SLOP_PX || Math.abs(dy) >= TOUCH_MOVE_SLOP_PX
}

/** 源卡抓起超时：80ms 很短以迅速跟手。 */
export function touchLongPressElapsed(elapsedMs: number): boolean {
  return elapsedMs >= TOUCH_LONG_PRESS_MS
}
