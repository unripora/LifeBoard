import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { bridge } from '../bridge'
import type { PluginHeaderCardDto } from '../bridge/types'
import { Icon, isIconName } from '../components/Icon'
import { disambiguateInstanceLabels } from '../instanceLabels'
import { surfaceContainer } from '../surface'
import { ResourceHeaderCard } from './ResourceHeaderCard'
import { TopbarEditDrawer } from './TopbarEditDrawer'
import { TopbarGroup } from './TopbarGroup'
import { enterEditDomain, leaveEditDomain } from './editSession'
import { TopbarPeek, type PeekEntry } from './TopbarPeek'
import {
  MEMORY_ITEM_ID,
  SCORE_ITEM_ID,
  defaultTopbarLayout,
  loadTopbarLayout,
  orderTopbarItems,
  pluginItemId,
  reconcileTopbarLayout,
  saveTopbarLayout,
  type TopbarItem,
} from './topbarLayout'

/** 顶栏卡片刷新间隔；插件不应把它当实时数据 */
const REFRESH_MS = 5 * 60 * 1000

type RenderEntry =
  | { key: string; item: TopbarItem }
  | {
      key: string
      group: { pluginId: string; title: string; icon: string; cards: PluginHeaderCardDto[] }
    }

/** 有动作的卡片继续留在顶栏一键触发，不参与聚合 */
function isActionCard(card: PluginHeaderCardDto): boolean {
  return Boolean(card.actionId || card.launch)
}

/**
 * 桌面顶栏卡片区。
 *
 * 由三类来源组成：宿主内置内存卡、兜底「今日得分」、插件 `headerUi` 卡片。
 * 点「编辑」打开纵向抽屉：拖动排序、图钉固定、眼睛隐藏，布局写入
 * `web.topbar.layout`，顶栏实时跟着变化。同插件的纯展示卡片合并成一个聚合入口，
 * 操作型卡片仍留在顶栏一键触发。
 */
export function TopbarCards({
  showEditButton = true,
  editing: externalEditing,
  onEditingChange,
}: {
  showEditButton?: boolean
  /** 移动端抽屉由外层统一维护编辑态，才能把确认按钮放在可见的抽屉头部 */
  editing?: boolean
  onEditingChange?: (next: boolean) => void
}) {
  const navigate = useNavigate()
  const [cards, setCards] = useState<PluginHeaderCardDto[]>([])
  const [loaded, setLoaded] = useState(false)
  const [score, setScore] = useState<number | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [layout, setLayout] = useState<TopbarItem[] | null>(null)
  // 顶栏是独立编辑域：进入后锁住下方卡片/按钮；由 `editing` 受控（移动端由 AndroidTopbarSheet 工具栏开关）。
  const [editingLocal, setEditingLocal] = useState(false)
  const editing = externalEditing ?? editingLocal
  const setTopbarEditing = useCallback((next: boolean) => {
    if (next) {
      if (!enterEditDomain('header')) return
    } else {
      leaveEditDomain('header')
    }
    if (onEditingChange) onEditingChange(next)
    else setEditingLocal(next)
  }, [onEditingChange])
  useEffect(() => () => leaveEditDomain('header'), [])
  // 右键卡片后的快速查看浮层：记录插件与鼠标位置
  const [peek, setPeek] = useState<{ pluginId: string; x: number; y: number } | null>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)

  // 横向滚动的顶栏看不到滚动条，Windows 纵向滚轮又不会自动转横向
  useEffect(() => {
    const element = scrollerRef.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return
      if (element.scrollWidth <= element.clientWidth) return
      // 触控板的横向手势交给浏览器原生处理
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
      event.preventDefault()
      element.scrollLeft += event.deltaY
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [])

  const refreshScore = useCallback(async () => {
    try {
      const overview = await bridge.call('panel.overview', { tabId: 'builtin_panel' })
      setScore(overview.available ? Math.round(overview.weightedScore) : null)
    } catch {
      // 保留上一次成功值
    }
  }, [])

  const refresh = useCallback(async () => {
    if (document.visibilityState !== 'visible') return
    try {
      const result = await bridge.call('plugin.header.list', {})
      setCards(result.cards)
      if (result.cards.length === 0) await refreshScore()
    } catch {
      // 顶栏不因插件失败弹错；保留上一次成功值
    } finally {
      setLoaded(true)
    }
  }, [refreshScore])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), REFRESH_MS)
    const onFocus = () => void refresh()
    window.addEventListener('focus', onFocus)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [refresh])

  useEffect(() => {
    let cancelled = false
    void loadTopbarLayout().then((saved) => {
      if (!cancelled) setLayout(saved)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // 今日得分只在没有插件卡片时出现，避免和它抢位置
  const showScore = loaded ? cards.length === 0 : true

  const ids = useMemo(() => {
    const list = [MEMORY_ITEM_ID]
    if (showScore) list.push(SCORE_ITEM_ID)
    for (const card of cards) list.push(pluginItemId(card.pluginId, card.cardId, card.instanceId))
    return list
  }, [cards, showScore])

  const items = useMemo(
    () => reconcileTopbarLayout(layout ?? defaultTopbarLayout(), ids),
    [layout, ids],
  )

  const visibleOrdered = useMemo(
    () => orderTopbarItems(items.filter((item) => !item.hidden)),
    [items],
  )

  const cardById = useMemo(() => {
    const map = new Map<string, PluginHeaderCardDto>()
    for (const card of cards) {
      map.set(pluginItemId(card.pluginId, card.cardId, card.instanceId), card)
    }
    return map
  }, [cards])

  /**
   * 卡片展示标题：插件有多个账号时才拼上「插件名·账号名」，
   * 单账号维持插件自己给的标题，避免顶栏每个卡片都多一截噪音。
   */
  const titleById = useMemo(() => {
    const map = new Map<string, string>()
    const byPlugin = new Map<string, PluginHeaderCardDto[]>()
    for (const card of cards) {
      const list = byPlugin.get(card.pluginId) ?? []
      list.push(card)
      byPlugin.set(card.pluginId, list)
    }
    for (const list of byPlugin.values()) {
      // 先按实例去重再算标签：同一账号有多张卡时不应被当成重名账号追加序号
      const instanceIds = [...new Set(list.map((card) => card.instanceId ?? ''))]
      const multiAccount = instanceIds.length > 1
      const labels = disambiguateInstanceLabels(
        instanceIds.map(
          (instanceId) =>
            list.find((card) => (card.instanceId ?? '') === instanceId)?.instanceLabel ||
            '默认账号',
        ),
      )
      const labelByInstance = new Map(instanceIds.map((id, index) => [id, labels[index]]))
      for (const card of list) {
        const id = pluginItemId(card.pluginId, card.cardId, card.instanceId)
        map.set(
          id,
          multiAccount
            ? `${card.pluginName || card.title}·${labelByInstance.get(card.instanceId ?? '')}`
            : card.title,
        )
      }
    }
    return map
  }, [cards])

  /**
   * 把同插件的纯展示卡片合并成一个入口；固定卡与操作型卡永远单列。
   * 编辑抽屉只改布局，不改变这里的聚合结果。
   */
  const renderEntries = useMemo<RenderEntry[]>(() => {
    const displayByPlugin = new Map<string, PluginHeaderCardDto[]>()
    for (const item of visibleOrdered) {
      const card = cardById.get(item.id)
      if (!card || item.pinned || isActionCard(card)) continue
      const list = displayByPlugin.get(card.pluginId) ?? []
      list.push(card)
      displayByPlugin.set(card.pluginId, list)
    }
    const entries: RenderEntry[] = []
    const grouped = new Set<string>()
    for (const item of visibleOrdered) {
      const card = cardById.get(item.id)
      const displayable = card && !item.pinned && !isActionCard(card)
      // 只有一张展示卡时不聚合：否则纯查看也要多点一次
      if (!card || !displayable || (displayByPlugin.get(card.pluginId)?.length ?? 0) < 2) {
        entries.push({ key: item.id, item })
        continue
      }
      if (grouped.has(card.pluginId)) continue
      grouped.add(card.pluginId)
      entries.push({
        key: `group:${card.pluginId}`,
        group: {
          pluginId: card.pluginId,
          title: card.pluginName || card.title,
          icon: card.icon,
          cards: displayByPlugin.get(card.pluginId) ?? [],
        },
      })
    }
    return entries
  }, [visibleOrdered, cardById])

  // 右键查看：该插件的全部卡片，包含顶栏里已隐藏的
  const peekEntries = useMemo<PeekEntry[]>(() => {
    if (!peek) return []
    const entries: PeekEntry[] = []
    for (const item of orderTopbarItems(items)) {
      const card = cardById.get(item.id)
      if (!card || card.pluginId !== peek.pluginId) continue
      entries.push({ card, hidden: item.hidden })
    }
    return entries
  }, [peek, items, cardById])

  function commit(next: TopbarItem[]) {
    setLayout(next)
    void saveTopbarLayout(next)
  }

  function openPeek(pluginId: string, x: number, y: number) {
    if (editing) return
    setPeek({ pluginId, x, y })
  }

  function move(fromId: string, toId: string) {
    // 按顶栏实际显示的顺序移动，避免固定项置顶后索引错位
    const current = orderTopbarItems(items)
    const from = current.findIndex((item) => item.id === fromId)
    const to = current.findIndex((item) => item.id === toId)
    // 固定项不参与拖动，也不允许把别的卡插到固定项之前
    if (from < 0 || to < 0 || from === to || current[to]?.pinned) return
    const next = [...current]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    commit(next)
  }

  function togglePin(id: string) {
    const target = items.find((item) => item.id === id)
    if (!target) return
    // 固定后移到最前；取消固定保持当前位置
    const next = target.pinned
      ? items.map((item) => (item.id === id ? { ...item, pinned: false } : item))
      : [{ ...target, pinned: true }, ...items.filter((item) => item.id !== id)]
    commit(next)
  }

  function toggleHidden(id: string) {
    commit(items.map((item) => (item.id === id ? { ...item, hidden: !item.hidden } : item)))
  }

  async function activatePlugin(card: PluginHeaderCardDto) {
    if (editing) return
    const itemId = pluginItemId(card.pluginId, card.cardId, card.instanceId)
    // 宿主级入口优先：launch 由宿主直接处理，不回传插件的 onAction
    if (card.launch === 'surface') {
      if (busy) return
      setBusy(itemId)
      try {
        // 先经桥落到宿主（授权/后端任务登记都在这里），成功后再进前台
        await bridge.call('surface.enter', {
          pluginId: card.pluginId,
          instanceId: card.instanceId,
          ...(card.launchRoute ? { route: card.launchRoute } : {}),
        })
        // 带上卡片的名字、图标与实例：折叠成浮标后仍能认出是哪个账号
        await surfaceContainer.open({
          pluginId: card.pluginId,
          label: card.pluginName || card.title,
          icon: card.icon,
          instanceId: card.instanceId,
          route: card.launchRoute ?? undefined,
        })
      } catch {
        // 宿主未实现 Surface 时静默，用户可重试；不弹错打断顶栏
      } finally {
        setBusy(null)
      }
      return
    }
    if (!card.actionId) {
      navigate(
        card.instanceId
          ? `/plugins/${card.pluginId}?instance=${encodeURIComponent(card.instanceId)}`
          : `/plugins/${card.pluginId}`,
      )
      return
    }
    if (busy) return
    setBusy(itemId)
    try {
      await bridge.call('plugin.action', {
        pluginId: card.pluginId,
        instanceId: card.instanceId,
        actionId: card.actionId,
        value: card.actionValue ?? undefined,
      })
      await refresh()
    } catch {
      // 插件动作失败不弹错；用户可重试
    } finally {
      setBusy(null)
    }
  }

  function renderCard(item: TopbarItem) {
    if (item.id === MEMORY_ITEM_ID) return <ResourceHeaderCard interactive={!editing} />
    if (item.id === SCORE_ITEM_ID) {
      return (
        <button
          type="button"
          className="lb-topbar-card lb-topbar-card-primary"
          onClick={() => navigate('/panel/builtin_panel')}
          disabled={editing}
          title="今日得分"
          aria-label={score == null ? '今日得分，暂无数据' : `今日得分 ${score} 分`}
        >
          <Icon name="star" size={15} className="lb-topbar-card-icon" />
          <span className="lb-topbar-card-value">{score == null ? '--' : score}</span>
          <span className="lb-topbar-card-caption">分</span>
        </button>
      )
    }
    const card = cardById.get(item.id)
    if (!card) return null
    const displayTitle = titleById.get(item.id) ?? card.title
    const toneClass =
      card.tone === 'PRIMARY' || card.tone === 'WARNING' || card.tone === 'ERROR'
        ? ` lb-topbar-card-${card.tone.toLowerCase()}`
        : ''
    return (
      <button
        type="button"
        className={`lb-topbar-card${toneClass}`}
        onClick={() => void activatePlugin(card)}
        onContextMenu={(event) => {
          event.preventDefault()
          openPeek(card.pluginId, event.clientX, event.clientY)
        }}
        disabled={editing || busy === item.id}
        title={displayTitle}
        aria-label={`${displayTitle} ${card.value}${card.caption ?? ''}`}
      >
        <Icon
          name={isIconName(card.icon) ? card.icon : 'dot'}
          size={15}
          className="lb-topbar-card-icon"
        />
        <span className="lb-topbar-card-value">{card.value}</span>
        {card.caption && <span className="lb-topbar-card-caption">{card.caption}</span>}
      </button>
    )
  }

  return (
    <div className="lb-topbar-cardbar">
      <div ref={scrollerRef} className="lb-topbar-cards" aria-label="顶栏卡片">
      {renderEntries.map((entry) =>
        'group' in entry ? (
            <TopbarGroup
              key={entry.key}
              title={entry.group.title}
              icon={entry.group.icon}
              cards={entry.group.cards}
              interactive={!editing}
              onContextMenu={(event) => openPeek(entry.group.pluginId, event.clientX, event.clientY)}
              onActivate={activatePlugin}
            />
          ) : (
            <FragmentSlot key={entry.key}>{renderCard(entry.item)}</FragmentSlot>
          ),
        )}
      </div>

      {showEditButton && loaded && (
        <button
          type="button"
          data-topbar-edit=""
          className={`lb-topbar-edit${editing ? ' lb-topbar-edit-active' : ''}`}
          onClick={() => {
            setPeek(null)
            setTopbarEditing(!editing)
          }}
          title={editing ? '完成编辑' : '编辑顶栏卡片'}
          aria-label={editing ? '完成编辑' : '编辑顶栏卡片'}
        >
          <Icon name={editing ? 'check' : 'settings'} size={14} />
        </button>
      )}
      {editing && (
        <TopbarEditDrawer
          items={items}
          cardById={cardById}
          score={score}
          onMove={move}
          onPin={togglePin}
          onHide={toggleHidden}
          onClose={() => setTopbarEditing(false)}
        />
      )}
      {peek && peekEntries.length > 0 && (
        <TopbarPeek
          title={peekEntries[0].card.pluginName || peekEntries[0].card.title || '插件'}
          x={peek.x}
          y={peek.y}
          entries={peekEntries}
          onActivate={activatePlugin}
          onClose={() => setPeek(null)}
        />
      )}
    </div>
  )
}

/** 非编辑态需要一个稳定的节点包裹，保持 flex 布局一致 */
function FragmentSlot({ children }: { children: ReactNode }) {
  return <>{children}</>
}
