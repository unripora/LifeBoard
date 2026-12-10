import type { PluginNodeDto } from '../bridge/types'
import { feedItemsOf } from './feed'

/**
 * `feed` 节点：一组可点条目（RSS、动态、播客更新等）。
 *
 * 只做展示与动作回传；条目清理（空标题、100 条上限、缩略图 scheme）在
 * [feedItemsOf] 里完成，便于单测。
 */
export function NodeFeed({
  node,
  onAction,
  busy,
}: {
  node: PluginNodeDto
  onAction: (actionId: string, value?: string) => void
  busy: boolean
}) {
  const items = feedItemsOf(node.feedItems)
  if (items.length === 0) {
    return <div className="lb-node-hint">{node.emptyHint ?? '暂无内容'}</div>
  }
  return (
    <div className="lb-node-feed">
      {items.map((item) => {
        const actionId = item.actionId ?? node.actionId ?? null
        const clickable = actionId != null && !busy
        return (
          <div
            key={item.key}
            className={`lb-node-feed-row${clickable ? ' lb-node-clickable' : ''}`}
            onClick={clickable ? () => onAction(actionId as string, item.payload) : undefined}
          >
            {item.thumbnail && (
              <img className="lb-node-feed-thumb" src={item.thumbnail} alt="" loading="lazy" />
            )}
            <div className="lb-node-feed-main">
              <div className="lb-node-feed-title">{item.title}</div>
              {item.subtitle && <div className="lb-node-feed-subtitle">{item.subtitle}</div>}
            </div>
            {item.timeLabel && <span className="lb-node-feed-time">{item.timeLabel}</span>}
          </div>
        )
      })}
    </div>
  )
}
