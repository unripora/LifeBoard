/**
 * 松手后的间隙计划已经持久化，但浏览器原生拖放收尾可能把GridStack子元素复原为旧顺序。
 * 仅负责将已确认几何写回当前活节点/样式；不改成员表、不压挤网格、不截获下一个手势。
 */
import type { GridStack } from 'gridstack'
import type { PanelGridItem } from './panelGrid'

interface LayoutNode {
  id?: string
  x?: number
  y?: number
  w?: number
  h?: number
  el?: HTMLElement
  _moving?: boolean
  _resizing?: boolean
  _lastUiPosition?: unknown
}
interface GridHandle {
  engine: { nodes: LayoutNode[] }
  getColumn: () => number
  _writePosAttr?: (el: HTMLElement, node: LayoutNode) => void
}

/** 返回取消回调；在松手后的下一帧、原生拖拽已结束且网格仍在页面上时应用精确几何。 */
export function applyConfirmedFreeLayout(
  grid: GridStack | null | undefined,
  layout: readonly PanelGridItem[] | null | undefined,
  rowHeight: number,
): () => void {
  if (!grid || !layout) return () => undefined
  const raf = window.requestAnimationFrame(() => {
    if (!grid.el.isConnected || document.querySelector('.ui-draggable-dragging')) return
    const current = grid as unknown as GridHandle
    if (!grid.getGridItems().length) return
    const ratio = Math.max(1, grid.getColumn()) / 12
    let maxRow = 0
    for (const item of layout) {
      const node = current.engine.nodes.find((value) => value.id === item.id)
      if (!node?.el) continue
      node.x = Math.round(item.x * ratio)
      node.y = item.y
      node.w = Math.max(1, Math.round(item.w * ratio))
      node.h = item.h
      delete node._moving
      delete node._resizing
      delete node._lastUiPosition
      const updatePosAttrs = current._writePosAttr?.bind(current)
      updatePosAttrs?.(node.el, node)
      maxRow = Math.max(maxRow, node.y + node.h)
    }
    // 只更新现有DOM/节点；不调用compact/batchUpdate(false)，避免按旧缓存把1重新推到3上方。
    grid.el.style.setProperty('height', `${maxRow * rowHeight}px`)
  })
  return () => window.cancelAnimationFrame(raf)
}
