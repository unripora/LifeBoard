/** 插件卡按内容高度自适应所在网格行数（非叠放格）：hooks 版本。 */
import { useCallback, useRef } from 'react'
import type { GridStackHandle } from 'gridstack/dist/react'
import { contentRowsForHeight, findGridElementByCardId } from './panelGridFit'

/** 把像素内容高度折算成网格行数并更新对应卡；保存 400ms 防抖。 */
export function useGridContentFit(
  gridRef: { current: GridStackHandle | null },
  onCommit: () => void,
) {
  const commitRef = useRef(onCommit)
  commitRef.current = onCommit
  const fitTimer = useRef<number | null>(null)
  return useCallback((cardId: string, contentHeight: number) => {
    const found = findGridElementByCardId(gridRef, cardId)
    if (!found) return
    const { grid, element } = found
    const node = (element as unknown as { gridstackNode?: { h?: number } }).gridstackNode
    const desired = contentRowsForHeight(contentHeight)
    if (Math.abs((node?.h ?? 0) - desired) < 1) return
    grid.update(element, { h: desired })
    if (fitTimer.current !== null) window.clearTimeout(fitTimer.current)
    fitTimer.current = window.setTimeout(() => {
      fitTimer.current = null
      commitRef.current()
    }, 400)
  }, [gridRef])
}
