import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import { SortableContext, horizontalListSortingStrategy, useSortable } from '@dnd-kit/sortable'
import { bridge } from '../bridge'
import type { PluginHeaderCardDto } from '../bridge/types'
import { Icon, isIconName } from '../components/Icon'
import { useSurface } from '../store/surface'
import { ResourceHeaderCard } from './ResourceHeaderCard'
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

/**
 * 桌面顶栏卡片区。
 *
 * 由三类来源组成：宿主内置内存卡、兜底「今日得分」、插件 `headerUi` 卡片。
 * 点「编辑」进入编辑态：拖动把手排序、图钉固定、眼睛隐藏，布局写入
 * `web.topbar.layout`。非编辑态卡片各自响应点击。
 */
export function TopbarCards() {
  const navigate = useNavigate()
  const [cards, setCards] = useState<PluginHeaderCardDto[]>([])
  const [loaded, setLoaded] = useState(false)
  const [score, setScore] = useState<number | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [layout, setLayout] = useState<TopbarItem[] | null>(null)
  const [editing, setEditing] = useState(false)

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }))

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
    for (const card of cards) list.push(pluginItemId(card.pluginId, card.cardId))
    return list
  }, [cards, showScore])

  const items = useMemo(
    () => reconcileTopbarLayout(layout ?? defaultTopbarLayout(), ids),
    [layout, ids],
  )

  const ordered = useMemo(() => {
    const shown = items.filter((item) => editing || !item.hidden)
    return orderTopbarItems(shown)
  }, [items, editing])

  const cardById = useMemo(() => {
    const map = new Map<string, PluginHeaderCardDto>()
    for (const card of cards) map.set(pluginItemId(card.pluginId, card.cardId), card)
    return map
  }, [cards])

  function commit(next: TopbarItem[]) {
    setLayout(next)
    void saveTopbarLayout(next)
  }

  function move(fromId: string, toId: string) {
    const from = items.findIndex((item) => item.id === fromId)
    const to = items.findIndex((item) => item.id === toId)
    // 固定项不参与拖动，也不允许把别的卡插到固定项之前
    if (from < 0 || to < 0 || from === to || items[to]?.pinned) return
    const next = [...items]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    commit(next)
  }

  function handleDragEnd(event: DragEndEvent) {
    const from = String(event.active.id)
    if (event.over) move(from, String(event.over.id))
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
    // 宿主级入口优先：launch 由宿主直接处理，不回传插件的 onAction
    if (card.launch === 'surface') {
      if (busy) return
      setBusy(card.cardId)
      try {
        // 先经桥落到宿主（授权/后端任务登记都在这里），成功后再进前台
        await bridge.call('surface.enter', { pluginId: card.pluginId })
        // 带上卡片的名字与图标：折叠成浮标后仍能认出是哪个插件
        await useSurface
          .getState()
          .enter(card.pluginId, { label: card.pluginName || card.title, icon: card.icon })
      } catch {
        // 宿主未实现 Surface 时静默，用户可重试；不弹错打断顶栏
      } finally {
        setBusy(null)
      }
      return
    }
    if (!card.actionId) {
      navigate(`/plugins/${card.pluginId}`)
      return
    }
    if (busy) return
    setBusy(card.cardId)
    try {
      await bridge.call('plugin.action', {
        pluginId: card.pluginId,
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
    const toneClass =
      card.tone === 'PRIMARY' || card.tone === 'WARNING' || card.tone === 'ERROR'
        ? ` lb-topbar-card-${card.tone.toLowerCase()}`
        : ''
    return (
      <button
        type="button"
        className={`lb-topbar-card${toneClass}`}
        onClick={() => void activatePlugin(card)}
        disabled={editing || busy === card.cardId}
        title={card.title}
        aria-label={`${card.title} ${card.value}${card.caption ?? ''}`}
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

  function renderSlot(item: TopbarItem) {
    const body = renderCard(item)
    if (!editing) return body
    return (
      <EditableSlot
        key={item.id}
        id={item.id}
        pinned={item.pinned}
        hidden={item.hidden}
        onPin={() => togglePin(item.id)}
        onHide={() => toggleHidden(item.id)}
      >
        {body}
      </EditableSlot>
    )
  }

  return (
    <div className={`lb-topbar-cards${editing ? ' lb-topbar-cards-editing' : ''}`} aria-label="顶栏卡片">
      {editing ? (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragEnd={handleDragEnd}
        >
          <SortableContext
            items={ordered.map((item) => item.id)}
            strategy={horizontalListSortingStrategy}
          >
            {ordered.map((item) => renderSlot(item))}
          </SortableContext>
        </DndContext>
      ) : (
        ordered.map((item) => <FragmentSlot key={item.id}>{renderCard(item)}</FragmentSlot>)
      )}

      {loaded && (
        <button
          type="button"
          className={`lb-topbar-edit${editing ? ' lb-topbar-edit-active' : ''}`}
          onClick={() => setEditing((value) => !value)}
          title={editing ? '完成编辑' : '编辑顶栏卡片'}
          aria-label={editing ? '完成编辑' : '编辑顶栏卡片'}
        >
          <Icon name={editing ? 'check' : 'settings'} size={14} />
        </button>
      )}
    </div>
  )
}

/** 非编辑态需要一个稳定的节点包裹，保持 flex 布局一致 */
function FragmentSlot({ children }: { children: ReactNode }) {
  return <>{children}</>
}

/** 编辑态单卡：拖动把手 + 卡片本体 + 固定/隐藏开关 */
function EditableSlot({
  id,
  pinned,
  hidden,
  onPin,
  onHide,
  children,
}: {
  id: string
  pinned: boolean
  hidden: boolean
  onPin: () => void
  onHide: () => void
  children: ReactNode
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: pinned })

  return (
    <div
      ref={setNodeRef}
      className={`lb-topbar-slot${isDragging ? ' lb-topbar-slot-dragging' : ''}${
        hidden ? ' lb-topbar-slot-hidden' : ''
      }`}
      style={{
        transform: transform ? `translate3d(${transform.x}px, 0, 0)` : undefined,
        transition: transition ?? undefined,
      }}
    >
      <button
        ref={setActivatorNodeRef}
        type="button"
        className="lb-topbar-grip"
        disabled={pinned}
        title={pinned ? '已固定，不参与拖动' : '拖动排序'}
        aria-label="拖动排序"
        {...attributes}
        {...listeners}
      >
        ⠿
      </button>
      {children}
      <button
        type="button"
        className={`lb-topbar-tool${pinned ? ' lb-topbar-tool-active' : ''}`}
        onClick={onPin}
        title={pinned ? '取消固定' : '固定到最前'}
        aria-label={pinned ? '取消固定' : '固定到最前'}
      >
        <Icon name="bookmark" size={13} />
      </button>
      <button
        type="button"
        className="lb-topbar-tool"
        onClick={onHide}
        title={hidden ? '显示' : '隐藏'}
        aria-label={hidden ? '显示' : '隐藏'}
      >
        <Icon name="eye" size={13} />
      </button>
    </div>
  )
}
