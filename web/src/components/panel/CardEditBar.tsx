import { useState } from 'react'
import type { PanelCardDto, PanelTabDto } from '../../bridge/types'
import { labelOf } from './PanelCards'

interface CardEditBarProps {
  card: PanelCardDto
  /** 可移动的目标页签（只含卡片页签，且不含当前页） */
  targets: PanelTabDto[]
  busy: boolean
  onToggleEnabled: () => void
  onDelete: () => void
  onMoveToTab: (toTabId: string) => void
  /** 图表卡专用：重新打开配置弹窗；其他类型不传 */
  onEditConfig?: () => void
}

/**
 * 单张卡的编辑条（M5b-B）。
 *
 * 只在编辑态渲染。删除做成两段式：卡片删掉后没有撤销入口，
 * 误点一次就少一张卡，所以先变成「确认删除」再执行，与页签管理弹窗一致。
 */
export function CardEditBar({
  card,
  targets,
  busy,
  onToggleEnabled,
  onDelete,
  onMoveToTab,
  onEditConfig,
}: CardEditBarProps) {
  const [confirming, setConfirming] = useState(false)

  return (
    <div className="lb-card-edit">
      <span className="lb-pill">{labelOf(card.type)}</span>
      {onEditConfig && (
        <button className="lb-btn" disabled={busy} onClick={onEditConfig}>
          编辑配置
        </button>
      )}
      <button className="lb-btn" disabled={busy} onClick={onToggleEnabled}>
        {card.enabled ? '隐藏' : '显示'}
      </button>
      {confirming ? (
        <button className="lb-btn lb-btn-danger" disabled={busy} onClick={onDelete}>
          确认删除
        </button>
      ) : (
        <button
          className="lb-btn"
          disabled={busy}
          onClick={() => setConfirming(true)}
        >
          删除
        </button>
      )}
      {targets.length > 0 && (
        <select
          className="lb-input lb-card-move"
          value=""
          disabled={busy}
          onChange={(event) => {
            const toTabId = event.target.value
            if (toTabId) {
              setConfirming(false)
              onMoveToTab(toTabId)
            }
          }}
        >
          <option value="">移到页签…</option>
          {targets.map((tab) => (
            <option key={tab.tabId} value={tab.tabId}>
              {tab.name}
            </option>
          ))}
        </select>
      )}
    </div>
  )
}
