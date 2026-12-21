import { memo, useEffect, useRef } from 'react'
import { useCharts } from '../../store/charts'
import { usePanels } from '../../store/panels'
import { CardEditBar } from './CardEditBar'
import { PanelCardView } from './PanelCardView'
import { usePanelActions, usePanelEdit, usePanelFit } from './panelContext'

/**
 * 单张卡片的内容。
 *
 * props 只有两个字符串（cardId / tabId），数据全部从 Zustand store 订阅：
 * 拖动、缩放期间父组件即使重渲染，memo 也会跳过这里，卡片内容不跟着逐帧重建。
 *
 * `deck` 为 true 时是面板「叠放」模式：卡框尺寸由上层按组 `w×h` 固定给出，
 * 不再按内容高度回写网格行数（也不触发 fitToContent）。
 */
function PanelCardItemBase({ cardId, tabId, deck = false }: { cardId: string; tabId: string; deck?: boolean }) {
  const actions = usePanelActions()
  const card = usePanels((s) => s.data?.cardsByTab[tabId]?.find((item) => item.cardId === cardId))
  const current = usePanels((s) => (s.overviewTabId === tabId ? s.overview : null))
  const chartData = useCharts((s) => (s.tabId === tabId ? s.data[cardId] : undefined))
  const { editing } = usePanelEdit()
  const fit = usePanelFit()
  // 用 ref 持有最新回调：测量 effect 只随卡片身份重建，不因父组件重渲染反复挂观察器
  const fitRef = useRef(fit)
  fitRef.current = fit
  const fitSlotRef = useRef<HTMLDivElement | null>(null)

  /**
   * 插件卡按内容实际高度自适应。
   *
   * 卡片高度由网格行数决定，这里测「卡片内第一个子元素」的自然高度（含卡片内边距与边框），
   * 换算成行数交给网格；只在非编辑态生效，编辑态把高度控制权留给用户拖拽。
   */
  useEffect(() => {
    if (editing || deck || card?.type !== 'PLUGIN_WIDGET') return
    const slot = fitSlotRef.current
    const cardEl = slot?.querySelector<HTMLElement>(':scope > .lb-card')
    if (!cardEl) return
    let frame = 0
    const measure = () => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        if (cardEl.classList.contains('ui-resizable-resizing')) return
        const content = cardEl.firstElementChild as HTMLElement | null
        if (!content) return
        const style = getComputedStyle(cardEl)
        const vertical =
          parseFloat(style.paddingTop) +
          parseFloat(style.paddingBottom) +
          parseFloat(style.borderTopWidth) +
          parseFloat(style.borderBottomWidth)
        const height =
          cardEl.scrollHeight > cardEl.clientHeight + 2
            ? // 卡片当前被压矮、内容溢出时以滚动高度为准，先长到能装下内容
              Math.max(content.getBoundingClientRect().height + vertical, cardEl.scrollHeight)
            : content.getBoundingClientRect().height + vertical
        if (height > 0) fitRef.current.fitToContent(cardId, height)
      })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(cardEl)
    // 卡片内容由插件异步加载/轮询更新，子树变化也要重新量一次
    const mutation = new MutationObserver(measure)
    mutation.observe(cardEl, { childList: true, subtree: true })
    measure()
    return () => {
      window.cancelAnimationFrame(frame)
      observer.disconnect()
      mutation.disconnect()
    }
  }, [card?.type, cardId, editing, deck])

  if (!card) return null

  return (
    <div
      ref={fitSlotRef}
      className={`lb-cardslot${card.enabled ? '' : ' lb-card-hidden'}${deck ? ' lb-cardslot--deck' : ''}`}
    >
      <PanelCardView
        card={card}
        current={current}
        chartData={chartData}
        todoActions={actions.todoActions}
        onReevaluate={actions.reevaluate}
        onOpenSourceHealth={actions.openSourceHealth}
        onRefreshHealth={actions.refreshHealth}
        onChangeSource={() => actions.openRebind(cardId)}
      />
    </div>
  )
}

export const PanelCardItem = memo(PanelCardItemBase)

/**
 * 卡片底部的编辑条。
 *
 * 单独拆开是因为它只依赖编辑态（低频变化），不会把编辑态塞进卡片内容的 props，
 * 内容组件也就不会因为进入/退出编辑而重渲染。
 */
function PanelCardEditSlotBase({ cardId, tabId }: { cardId: string; tabId: string }) {
  const { editing, busy, targets } = usePanelEdit()
  const actions = usePanelActions()
  const card = usePanels((s) => s.data?.cardsByTab[tabId]?.find((item) => item.cardId === cardId))
  const deleteCard = usePanels((s) => s.deleteCard)
  const setCardEnabled = usePanels((s) => s.setCardEnabled)
  const moveCardToTab = usePanels((s) => s.moveCardToTab)

  if (!editing || !card) return null

  return (
    <CardEditBar
      card={card}
      targets={targets}
      busy={busy}
      onToggleEnabled={() =>
        actions.run(
          () => setCardEnabled(cardId, !card.enabled),
          '切换显示状态失败：卡片可能已被删除',
        )
      }
      onDelete={() =>
        actions.run(() => deleteCard(tabId, cardId), '删除失败：卡片可能已被删除')
      }
      onMoveToTab={(toTabId) =>
        actions.run(
          () => moveCardToTab(cardId, tabId, toTabId),
          '移动失败：目标页签里已有同样的卡片',
        )
      }
      onEditConfig={card.type === 'CHART' ? () => actions.openChartConfig(cardId) : undefined}
    />
  )
}

export const PanelCardEditSlot = memo(PanelCardEditSlotBase)
