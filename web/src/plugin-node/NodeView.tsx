import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { bridge } from '../bridge'
import type { PluginNodeDto } from '../bridge/types'
import { Card } from '../components/Card'
import { PluginFrame } from '../plugin-iframe/PluginFrame'
import { pluginWebKey, usePluginWeb } from '../store/pluginWeb'
import { surfaceContainer } from '../surface'
import { useWidgets, widgetCacheKey } from '../store/widgets'
import { InputNodeView, SelectNodeView, SliderNodeView } from './NodeControls'
import { NodeChat } from './NodeChat'
import { NodeFeed } from './NodeFeed'
import { NodeMedia } from './NodeMedia'
import { NodePicker } from './NodePicker'
import { NodeQuestion } from './NodeQuestion'
import { PluginChart } from './PluginChart'

/** 一次交互的提交函数；值只对按钮/开关/滑块等有载荷的节点有意义 */
type ActionHandler = (actionId: string, value?: string) => void

/**
 * 节点树所属插件。
 *
 * 节点里的 `launch: 'surface'` 需要知道打开哪个插件；把 pluginId 逐层透传会
 * 污染所有 Children/Sheet 调用，这里用一个最小上下文只在根处声明一次。
 */
interface NodePluginScopeValue {
  pluginId: string
  /** 节点所属账号实例；空串表示默认实例 */
  instanceId: string
}

const NodePluginContext = createContext<NodePluginScopeValue | null>(null)

export function PluginNodeScope({
  pluginId,
  instanceId = '',
  children,
}: {
  pluginId: string
  instanceId?: string
  children: ReactNode
}) {
  return (
    <NodePluginContext.Provider value={{ pluginId, instanceId }}>
      {children}
    </NodePluginContext.Provider>
  )
}

/**
 * 打开插件沉浸页；地址由宿主按实例向运行时解析，节点不再携带 URL。
 * `route` 只是站内位置标识（如某条记录），由插件自己拼成完整地址。
 */
async function openImmersive(pluginId: string | null, instanceId: string, route?: string) {
  if (!pluginId) return
  try {
    await bridge.call('surface.enter', {
      pluginId,
      instanceId,
      ...(route ? { route } : {}),
    })
  } catch {
    return
  }
  await surfaceContainer.open({ pluginId, instanceId, route })
}

/**
 * 插件节点渲染子集（M5b-E）。
 *
 * ## 与 Compose 的关系
 *
 * 节点类型、语义档位（spacing/tone/emphasis）与 Compose 的 `PluginNodeTree`
 * 一一对应，差别只在实现技术：这里用 div/SVG，Compose 用 Box/Canvas。
 * 宿主不认识的类型统一画成说明块，绝不白屏。
 *
 * ## 交互
 *
 * 交互节点把 `actionId` + 值交给 [WidgetCard]，由它经 `plugin.action` 回传插件；
 * 成功后重拉该 widget 的树。动作执行期间 `busy` 为真，所有交互节点禁用，
 * 与 Compose 的「busy 时禁用交互」一致。
 */
export function NodeView({
  node,
  onAction,
  onSessionSubmit,
  busy,
  isRoot = false,
}: {
  node: PluginNodeDto
  onAction: ActionHandler
  onSessionSubmit: (key: string, text: string) => void
  busy: boolean
  /** 根节点：页签卡片外层已有边框，根节点不再画第二层卡片 */
  isRoot?: boolean
}) {
  const scope = useContext(NodePluginContext)
  const pluginId = scope?.pluginId ?? null
  const instanceId = scope?.instanceId ?? ''
  switch (node.type) {
    case 'column':
      return (
        <div className={`lb-node-column${node.card && !isRoot ? ' lb-node-card' : ''}`}>
          {node.title ? <div className="lb-node-title">{node.title}</div> : null}
          <Children node={node} onAction={onAction} onSessionSubmit={onSessionSubmit} busy={busy} />
        </div>
      )
    case 'row':
      return (
        <div className={`lb-node-row${node.wrap === false ? ' lb-node-nowrap' : ''}`}>
          <Children node={node} onAction={onAction} onSessionSubmit={onSessionSubmit} busy={busy} />
        </div>
      )
    case 'spacer':
      return <div className={`lb-node-spacer lb-space-${(node.size ?? 'NORMAL').toLowerCase()}`} />
    case 'divider':
      return <hr className="lb-node-divider" />
    case 'collapsible':
      return (
        <details className="lb-node-collapsible" open={!node.collapsed}>
          <summary>
            <span>{node.title ?? '详情'}</span>
            {node.summary ? <span className="lb-node-hint">{node.summary}</span> : null}
          </summary>
          <Children node={node} onAction={onAction} onSessionSubmit={onSessionSubmit} busy={busy} />
        </details>
      )
    case 'sheet':
      return (
        <SheetNodeView
          node={node}
          onAction={onAction}
          onSessionSubmit={onSessionSubmit}
          busy={busy}
        />
      )
    case 'when':
      return node.condition ? (
        <Children node={node} onAction={onAction} onSessionSubmit={onSessionSubmit} busy={busy} />
      ) : (
        <Children
          node={{ ...node, children: node.fallback ?? [] }}
          onAction={onAction}
          onSessionSubmit={onSessionSubmit}
          busy={busy}
        />
      )
    case 'grid': {
      const columns = typeof node.columns === 'number' ? Math.min(Math.max(node.columns, 1), 4) : 2
      return (
        <div
          className="lb-node-grid"
          style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
        >
          <Children node={node} onAction={onAction} onSessionSubmit={onSessionSubmit} busy={busy} />
        </div>
      )
    }
    case 'tabs':
      return (
        <TabsNodeView
          node={node}
          onAction={onAction}
          onSessionSubmit={onSessionSubmit}
          busy={busy}
        />
      )
    case 'text':
      return (
        <div className={`lb-node-text${node.card && !isRoot ? ' lb-node-card' : ''}`}>
          {node.title ? (
            <div
              className={`lb-node-text-title${
                node.emphasis === 'HEADING' ? ' lb-node-heading' : ''
              }`}
            >
              {node.title}
            </div>
          ) : null}
          {node.bound ? (
            <div className="lb-node-hint">内容由插件实时提供</div>
          ) : (
            <div
              className={`lb-node-body${node.emphasis === 'CAPTION' ? ' lb-node-caption' : ''}`}
            >
              {node.body ?? ''}
            </div>
          )}
        </div>
      )
    case 'status':
      return (
        <div className="lb-node-status">
          <span className="lb-node-status-label">{node.label ?? ''}</span>
          <span className={`lb-node-status-value ${toneClass(node.tone)}`}>
            {node.bound ? '由插件提供' : node.value ?? ''}
          </span>
          {node.detail ? <span className="lb-node-hint">{node.detail}</span> : null}
        </div>
      )
    case 'chart':
      return (
        <div className="lb-node-chart">
          {node.title ? <div className="lb-node-title">{node.title}</div> : null}
          <PluginChart node={node} />
        </div>
      )
    case 'image':
      return node.dataUri ? (
        <img
          className="lb-node-image"
          src={node.dataUri}
          alt={node.contentDescription ?? ''}
          style={{ aspectRatio: String(node.aspectRatio ?? 1.6) }}
        />
      ) : null
    case 'progress': {
      const fraction = Math.min(Math.max(node.fraction ?? 0, 0), 1)
      return (
        <div className="lb-node-progress">
          <div className="lb-node-progress-head">
            <span>{node.label ?? ''}</span>
            <span className={`lb-node-hint ${toneClass(node.tone)}`}>{node.valueText ?? ''}</span>
          </div>
          <div className="lb-node-progress-track">
            <div
              className="lb-node-progress-fill"
              style={{ width: `${Math.round(fraction * 100)}%` }}
            />
          </div>
        </div>
      )
    }
    case 'code':
      return <pre className="lb-node-code">{node.code ?? ''}</pre>
    case 'list': {
      const items = node.items ?? []
      if (items.length === 0) {
        return <div className="lb-node-hint">{node.emptyHint ?? '暂无内容'}</div>
      }
      const payloads = node.itemPayloads ?? []
      return (
        <div
          className={`lb-node-list${node.dense ? ' lb-node-list-dense' : ''}`}
          style={node.maxHeightDp ? { maxHeight: node.maxHeightDp, overflowY: 'auto' } : undefined}
        >
          {items.map((row, index) => {
            const clickable = node.itemActionId != null && !busy
            return (
              <div
                key={index}
                className={`lb-node-list-row${clickable ? ' lb-node-clickable' : ''}${
                  node.separator !== false && index > 0 ? ' lb-node-list-separated' : ''
                }`}
                onClick={
                  clickable
                    ? () => onAction(node.itemActionId as string, payloads[index] ?? '')
                    : undefined
                }
              >
                {row.map((child, childIndex) => (
                  <NodeView
                    key={childIndex}
                    node={child}
                    onAction={onAction}
                    onSessionSubmit={onSessionSubmit}
                    busy={busy}
                  />
                ))}
              </div>
            )
          })}
        </div>
      )
    }
    case 'table': {
      const columns = Array.isArray(node.columns) ? node.columns : []
      return (
        <div className="lb-node-table-wrap">
          <table className="lb-node-table">
            <thead>
              <tr>
                {columns.map((column, index) => (
                  <th key={index} style={{ textAlign: alignOf(column.align) }}>
                    {column.title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(node.rows ?? []).map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {columns.map((column, columnIndex) => (
                    <td key={columnIndex} style={{ textAlign: alignOf(column.align) }}>
                      {row[columnIndex] ?? ''}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    }
    case 'keyValue':
      return (
        <div className="lb-node-kv">
          {(node.entries ?? []).map((entry, index) => (
            <div className="lb-node-kv-row" key={index}>
              <span className="lb-node-hint">{entry.key}</span>
              <span className={toneClass(entry.tone)}>{entry.value}</span>
            </div>
          ))}
        </div>
      )
    case 'button': {
      const launch = node.launch === 'surface'
      const disabled = busy || node.enabled === false || (!node.actionId && !launch)
      return (
        <button
          className={`lb-btn${node.primary ? ' lb-btn-primary' : ''}`}
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation()
            if (launch) void openImmersive(pluginId, instanceId, node.launchRoute ?? undefined)
            else if (node.actionId) onAction(node.actionId, node.payload ?? undefined)
          }}
        >
          {node.label ?? '按钮'}
        </button>
      )
    }
    case 'input':
      return (
        <InputNodeView
          node={node}
          onAction={onAction}
          onSessionSubmit={onSessionSubmit}
          busy={busy}
        />
      )
    case 'select':
      return <SelectNodeView node={node} onAction={onAction} busy={busy} />
    case 'toggle': {
      const disabled = busy || node.enabled === false || !node.actionId
      return (
        <label className="lb-node-toggle">
          <input
            type="checkbox"
            checked={node.checked === true}
            disabled={disabled}
            onChange={() => {
              if (node.actionId) onAction(node.actionId, String(!node.checked))
            }}
          />
          <span>{node.label ?? ''}</span>
        </label>
      )
    }
    case 'slider':
      return <SliderNodeView node={node} onAction={onAction} busy={busy} />
    case 'chat':
      return <NodeChat node={node} />
    case 'picker':
      return <NodePicker node={node} onAction={onAction} busy={busy} />
    case 'question':
      return <NodeQuestion node={node} onAction={onAction} busy={busy} />
    case 'feed':
      return (
        <NodeFeed
          node={node}
          onAction={onAction}
          onLaunch={(route) => void openImmersive(pluginId, instanceId, route)}
          busy={busy}
        />
      )
    case 'audio':
    case 'video':
      return <NodeMedia node={node} pluginId={pluginId} />
    default:
      return <div className="lb-node-unsupported">{node.label ?? '此端暂不支持的节点'}</div>
  }
}

/**
 * 页签里的一张插件卡片：加载树 + 交互回传 + 动作后刷新。
 *
 * 窗口重新聚焦时也刷新一次：阶段 E 不做实时推送，这是「回到应用看到最新内容」
 * 的最低成本替代；真正的 `ctx.live` 随 M6 收口。
 */
export function WidgetCard({
  pluginId,
  widgetId,
  instanceId = '',
}: {
  pluginId: string
  widgetId: string
  /** 卡片绑定的账号实例；默认实例为空串 */
  instanceId?: string
}) {
  const key = widgetCacheKey(pluginId, widgetId, instanceId)
  // M7：先问宿主有没有网页入口。包内网页（web/index.html）本身就是这张卡的界面，
  // 用 iframe 渲染；外部站点是完整应用，塞不进卡片，见下面的 useTree。
  const pageKey = pluginWebKey(pluginId, instanceId, 'view')
  const page = usePluginWeb((s) => s.pages[pageKey])
  const pageChecked = usePluginWeb((s) => s.checked[pageKey])
  const pageError = usePluginWeb((s) => s.errors[pageKey])
  const loadPage = usePluginWeb((s) => s.load)
  // 网页入口查询失败时暂时回落到节点树（下次挂载或缓存失效后会重试）
  const pageSettled = pageChecked || !!pageError
  /**
   * 卡片形态由插件声明决定。
   *
   * 外部站点（manifest `web.external`）是一套完整网页，宽高都放不进卡片，
   * iframe 会被 X-Frame-Options 拦掉、只剩一片空白；而插件在 `widget` 里声明的
   * 节点树本来就是为卡片写的。所以**外部站点一律用节点树**，包内网页才继续走 iframe。
   */
  const externalSite = page?.available === true && !!page.external
  const useTree = pageSettled && (page?.available !== true || externalSite)

  const tree = useWidgets((s) => s.trees[key])
  const loading = useWidgets((s) => s.loading[key])
  const error = useWidgets((s) => s.errors[key])
  // 树是否已有结论：`null` 表示插件确实没有这张卡，与「还没读回来」是两件事
  const treeSettled = tree !== undefined || !!error
  const loadTree = useWidgets((s) => s.loadTree)
  const runAction = useWidgets((s) => s.action)
  const submitSession = useWidgets((s) => s.submitSession)
  const startPolling = useWidgets((s) => s.startPolling)
  const stopPolling = useWidgets((s) => s.stopPolling)

  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  // 挂载时、以及缓存被失效（插件安装/启停/变更）后 checked 回到 false 时重新拉取；
  // 上次失败（只记 errors 不标 checked）的插件在卡片重新挂载时也会重试
  useEffect(() => {
    if (!pageChecked) void loadPage(pluginId, instanceId)
  }, [pluginId, instanceId, pageChecked, loadPage])

  useEffect(() => {
    if (!useTree) return
    void loadTree(pluginId, widgetId, instanceId)
  }, [useTree, pluginId, widgetId, instanceId, loadTree])

  useEffect(() => {
    if (!useTree) return
    const onFocus = () => {
      void loadTree(pluginId, widgetId, instanceId)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [useTree, pluginId, widgetId, instanceId, loadTree])

  // 含绑定节点的卡片靠轮询逼近实时；iframe 形态由插件自己的事件驱动
  useEffect(() => {
    if (!useTree) return
    startPolling(pluginId, widgetId, instanceId)
    return () => stopPolling(pluginId, widgetId, instanceId)
  }, [useTree, pluginId, widgetId, instanceId, startPolling, stopPolling])

  async function handleAction(actionId: string, value?: string) {
    if (busy) return
    setBusy(true)
    setNotice(null)
    try {
      const result = await runAction(pluginId, widgetId, actionId, value, instanceId)
      if (!result.ok) setNotice(result.message ?? '操作失败')
      else if (result.message) setNotice(result.message)
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function handleSessionSubmit(sessionKey: string, text: string) {
    if (busy) return
    if (!text.trim()) return
    setBusy(true)
    setNotice(null)
    try {
      const result = await submitSession(pluginId, widgetId, sessionKey, text, instanceId)
      if (!result.ok) setNotice(result.message ?? '发送失败')
      else if (result.message) setNotice(result.message)
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  if (!pageSettled) {
    return (
      <Card>
        <div className="lb-card-muted">正在读取插件页面…</div>
      </Card>
    )
  }

  if (externalSite && treeSettled && !tree) {
    // 外部网页入口不在插件包里，是另一套完整应用：塞进卡片只会得到一张缩小的
    // 登录页。它该去的地方是沉浸层（那里铺满视口、且不挂 sandbox）。
    // 只有插件确实没声明这张卡时才走这里；声明了就以节点树为准。
    return (
      <Card>
        <div className="lb-card-muted">这个插件只有外部网页入口，需要在沉浸式页面里打开。</div>
        <button
          type="button"
          className="lb-btn lb-btn-primary"
          onClick={() => {
            void (async () => {
              try {
                await bridge.call('surface.enter', { pluginId, instanceId })
              } catch {
                // 宿主未实现 Surface 时不硬闯：保持卡片状态，用户可再试
                return
              }
              await surfaceContainer.open({ pluginId, instanceId })
            })()
          }}
        >
          在沉浸页打开
        </button>
      </Card>
    )
  }

  if (page?.available && !externalSite) {
    return (
      <Card>
        <PluginFrame pluginId={pluginId} instanceId={instanceId} title={page.entry ?? undefined} />
      </Card>
    )
  }

  return (
    <Card>
      {tree ? (
        <PluginNodeScope pluginId={pluginId} instanceId={instanceId}>
          <NodeView
            node={tree}
            isRoot
            onAction={(id, value) => void handleAction(id, value)}
            onSessionSubmit={(key, text) => void handleSessionSubmit(key, text)}
            busy={busy}
          />
        </PluginNodeScope>
      ) : loading ? (
        <div className="lb-card-muted">正在读取插件卡片…</div>
      ) : (
        <div className="lb-card-muted">
          {error ? `插件卡片加载失败：${error}` : '这张卡片暂时不可用（插件缺失或已移除该模块）'}
        </div>
      )}
      {notice ? <div className="lb-node-hint">{notice}</div> : null}
    </Card>
  )
}

function Children({
  node,
  onAction,
  onSessionSubmit,
  busy,
}: {
  node: PluginNodeDto
  onAction: ActionHandler
  onSessionSubmit: (key: string, text: string) => void
  busy: boolean
}) {
  return (
    <>
      {(node.children ?? []).map((child, index) => (
        <NodeView
          key={child.id ?? index}
          node={child}
          onAction={onAction}
          onSessionSubmit={onSessionSubmit}
          busy={busy}
        />
      ))}
    </>
  )
}

/**
 * 页签容器（`tabs`）。
 *
 * 详情页会把根上的 `tabs` 提升为整页页签（见 pluginTabs.ts），这里的实现服务于
 * 嵌套在卡片、悬浮窗或主界面插件卡里的 `tabs`：同一份子树在别处也能就地切换。
 * 页签名取子节点的 `title`；子节点是 column 时只渲染它的 children，避免标题重复。
 */
function TabsNodeView({
  node,
  onAction,
  onSessionSubmit,
  busy,
}: {
  node: PluginNodeDto
  onAction: ActionHandler
  onSessionSubmit: (key: string, text: string) => void
  busy: boolean
}) {
  const tabs = node.children ?? []
  const [active, setActive] = useState(0)
  if (tabs.length === 0) return null
  const index = active < tabs.length ? active : 0
  const current = tabs[index]
  return (
    <div className="lb-node-tabs">
      <div className="lb-tabs" role="tablist">
        {tabs.map((tab, tabIndex) => (
          <button
            key={tab.id ?? tabIndex}
            type="button"
            role="tab"
            aria-selected={tabIndex === index}
            className={`lb-tab${tabIndex === index ? ' lb-tab-active' : ''}`}
            onClick={() => setActive(tabIndex)}
          >
            {tab.title?.trim() || `页签 ${tabIndex + 1}`}
          </button>
        ))}
      </div>
      <div className="lb-node-tabs-body" role="tabpanel">
        {current.type === 'column' ? (
          <Children
            node={{ ...current, title: undefined }}
            onAction={onAction}
            onSessionSubmit={onSessionSubmit}
            busy={busy}
          />
        ) : (
          <NodeView
            node={current}
            onAction={onAction}
            onSessionSubmit={onSessionSubmit}
            busy={busy}
          />
        )}
      </div>
    </div>
  )
}

/** 悬浮窗：入口一行，内容放进覆盖层；点遮罩或关闭按钮收起 */
function SheetNodeView({
  node,
  onAction,
  onSessionSubmit,
  busy,
}: {
  node: PluginNodeDto
  onAction: ActionHandler
  onSessionSubmit: (key: string, text: string) => void
  busy: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button className="lb-node-trigger" onClick={() => setOpen(true)}>
        <span>{node.triggerLabel ?? '查看详情'}</span>
        {node.triggerDetail ? <span className="lb-node-hint">{node.triggerDetail}</span> : null}
      </button>
      {open && (
        <div className="lb-modal" role="dialog" aria-modal="true" onClick={() => setOpen(false)}>
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>{node.title ?? '详情'}</strong>
              <button className="lb-btn" onClick={() => setOpen(false)}>
                关闭
              </button>
            </div>
            <Children node={node} onAction={onAction} onSessionSubmit={onSessionSubmit} busy={busy} />
          </div>
        </div>
      )}
    </>
  )
}

function toneClass(tone?: string): string {
  switch (tone) {
    case 'OK':
      return 'lb-tone-ok'
    case 'WARN':
      return 'lb-tone-warn'
    case 'ERROR':
      return 'lb-tone-error'
    default:
      return ''
  }
}

function alignOf(align: string): 'left' | 'center' | 'right' {
  if (align === 'CENTER') return 'center'
  if (align === 'END') return 'right'
  return 'left'
}
