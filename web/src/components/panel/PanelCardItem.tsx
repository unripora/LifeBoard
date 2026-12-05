import { memo } from 'react'
import { useCharts } from '../../store/charts'
import { usePanels } from '../../store/panels'
import { CardEditBar } from './CardEditBar'
import { PanelCardView } from './PanelCardView'
import { usePanelActions, usePanelEdit } from './panelContext'

/**
 * 单张卡片的内容。
 *
 * props 只有两个字符串（cardId / tabId），数据全部从 Zustand store 订阅：
 * 拖动、缩放期间父组件即使重渲染，memo 也会跳过这里，卡片内容不跟着逐帧重建。
 */
function PanelCardItemBase({ cardId, tabId }: { cardId: string; tabId: string }) {
  const actions = usePanelActions()
  const card = usePanels((s) => s.data?.cardsByTab[tabId]?.find((item) => item.cardId === cardId))
  const current = usePanels((s) => (s.overviewTabId === tabId ? s.overview : null))
  const chartData = useCharts((s) => (s.tabId === tabId ? s.data[cardId] : undefined))

  if (!card) return null

  return (
    <div className={`lb-cardslot${card.enabled ? '' : ' lb-card-hidden'}`}>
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
