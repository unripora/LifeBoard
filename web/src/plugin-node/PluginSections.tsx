import { Fragment } from 'react'
import type { PluginNodeDto } from '../bridge/types'
import { NodeView, PluginNodeScope } from './NodeView'

type ActionHandler = (actionId: string, value?: string) => void

/**
 * 详情页「插件自定义」的分节渲染。
 *
 * ## 为什么由宿主分节
 *
 * 插件只声明结构（`detailUi` 的节点树），视觉由宿主决定。
 * 宿主把数组根包成了 `column(card=false)`，若原样交给 [NodeView]，
 * 顶层各块只有 10px 间距、还都没有卡片外壳，整屏内容会连成一片。
 *
 * 这里把根节点的直接子节点逐块渲染：每块独立成卡，块与块之间留白分界；
 * 插件自己已声明 `card: true` 的节点直接沿用它的卡片，避免卡片套卡片。
 *
 * ## 不拆的情况
 *
 * - 根不是 `column`：整棵树就是一块；
 * - 根 `column` 带标题：插件明确要求「一张带标题的卡」，不拆它的子节点。
 */

/** 节点自身就是一张卡（与 NodeView 的 `lb-node-card` 判定保持一致） */
function drawsOwnCard(node: PluginNodeDto): boolean {
  return (node.type === 'column' || node.type === 'text') && node.card === true
}

/** 结构性节点：不单独套卡，直接夹在各卡之间 */
function isStructural(node: PluginNodeDto): boolean {
  return (
    node.type === 'row' ||
    node.type === 'spacer' ||
    node.type === 'divider' ||
    node.type === 'when' ||
    node.type === 'sheet'
  )
}

export function PluginSections({
  pluginId,
  instanceId = '',
  root,
  busy,
  onAction,
  onSessionSubmit,
}: {
  pluginId: string
  instanceId?: string
  root: PluginNodeDto
  busy: boolean
  onAction: ActionHandler
  onSessionSubmit: (key: string, text: string) => void
}) {
  const split = root.type === 'column' && !root.title
  const sections = split ? root.children ?? [] : [root]

  if (sections.length === 0) {
    return <div className="lb-hint">插件还没有声明任何展示内容。</div>
  }

  return (
    <div className="lb-plugin-sections">
      {sections.map((node, index) => {
        const key = node.id ?? `${node.type}-${index}`
        const body = (
          <PluginNodeScope pluginId={pluginId} instanceId={instanceId}>
            <NodeView
              node={node}
              busy={busy}
              onAction={onAction}
              onSessionSubmit={onSessionSubmit}
            />
          </PluginNodeScope>
        )

        if (isStructural(node) || drawsOwnCard(node)) {
          return <Fragment key={key}>{body}</Fragment>
        }
        return (
          <div className="lb-plugin-section" key={key}>
            {body}
          </div>
        )
      })}
    </div>
  )
}
