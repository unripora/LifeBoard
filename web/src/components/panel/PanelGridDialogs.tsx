/** 网格页签的弹窗与编辑态底部操作条（只承载已有 AddCardDialog / 图表配置 / 换源 / 卡编辑动作的入口）。 */
import { usePanels } from '../../store/panels'
import type { PanelCardDto, PanelTabDto } from '../../bridge/types'
import { AddCardDialog } from './AddCardDialog'
import { ChartConfigDialog } from './ChartConfigDialog'
import { RebindMetricDialog } from './RebindMetricDialog'
import { PanelCardEditSlot } from './PanelCardItem'

export function PanelGridDialogs({
  tab,
  cards,
  editing,
  selectedCard,
  dialogOpen,
  editingChart,
  rebinding,
  run,
  onDialogClose,
  onCancelChart,
  onCloseRebind,
  onRebindPicked,
  onClearSelection,
}: {
  tab: PanelTabDto
  cards: PanelCardDto[]
  editing: boolean
  selectedCard: PanelCardDto | null
  dialogOpen: boolean
  editingChart: PanelCardDto | null
  rebinding: PanelCardDto | null
  run: (action: () => Promise<boolean>, failMessage: string) => void
  onDialogClose: () => void
  onCancelChart: () => void
  onCloseRebind: () => void
  onRebindPicked: () => void
  onClearSelection: () => void
}) {
  return (
    <>
      {dialogOpen && <AddCardDialog tabId={tab.tabId} cards={cards} onClose={onDialogClose} />}

      {editingChart && (
        <ChartConfigDialog
          initial={editingChart.configJson}
          onCancel={onCancelChart}
          onConfirm={(configJson) => {
            const card = editingChart
            onCancelChart()
            run(
              () => usePanels.getState().updateCardConfig(tab.tabId, card.cardId, configJson),
              '图表配置保存失败：配置可能不完整',
            )
          }}
        />
      )}

      {rebinding && (
        <RebindMetricDialog
          disabled={occupiedBindings(cards, rebinding.cardId)}
          onPick={(sourceKey, metricKey, instanceId) => {
            const card = rebinding
            run(async () => {
              const ok = await usePanels.getState().rebindCardMetric(tab.tabId, card.cardId, sourceKey, metricKey, instanceId)
              if (ok) onRebindPicked()
              return ok
            }, '换源失败：这个指标可能已被本页签的另一张卡使用')
          }}
          onClose={onCloseRebind}
        />
      )}

      {editing && (
        <div className="lb-edit-dock">
          {selectedCard ? (
            <>
              <PanelCardEditSlot cardId={selectedCard.cardId} tabId={tab.tabId} />
              <button className="lb-btn" onClick={onClearSelection}>
                取消选择
              </button>
            </>
          ) : (
            <span className="lb-card-muted">点击卡片，在底部操作它</span>
          )}
        </div>
      )}
    </>
  )
}

/** 本页签其他指标卡已占用的绑定（换源时禁用）；账号实例不同不算占用 */
function occupiedBindings(cards: PanelCardDto[], currentCardId: string): Set<string> {
  const taken = new Set<string>()
  for (const card of cards) {
    if (card.type !== 'METRIC' || card.cardId === currentCardId) continue
    if (!card.sourceKey) continue
    taken.add(`${card.sourceKey}:${card.instanceId ?? ''}:${card.metricKey ?? ''}`)
  }
  return taken
}
