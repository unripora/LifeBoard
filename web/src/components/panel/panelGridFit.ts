/** 插件卡按内容高度自适应所在网格行数：纯换算 + 一次 update（保存防抖由调用方负责）。 */
import type { GridStackHandle } from 'gridstack/dist/react'
import { PANEL_GRID_MARGIN, PANEL_GRID_ROW_HEIGHT } from './panelGrid'

/** 内容像素高 + 卡间距 → 20px 行高下行数（8..40 行 clamp，与既有卡片默认高度范围一致）。 */
export function contentRowsForHeight(contentHeight: number): number {
  return Math.max(8, Math.min(40, Math.ceil((contentHeight + PANEL_GRID_MARGIN) / PANEL_GRID_ROW_HEIGHT)))
}

/** 找到 id 对应的网格节点元素（只依赖 GridStack 公开的 getGridItems）。 */
export function findGridElementByCardId(gridRef: { current: GridStackHandle | null }, cardId: string) {
  const grid = gridRef.current?.getGrid()
  if (!grid) return null
  const element = grid.getGridItems().find((item) => {
    const node = (item as unknown as { gridstackNode?: { id?: string } }).gridstackNode
    return node?.id === cardId
  })
  return element ? { grid, element } : null
}
