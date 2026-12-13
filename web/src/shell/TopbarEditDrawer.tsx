import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import type { PluginHeaderCardDto } from '../bridge/types'
import { Icon, isIconName } from '../components/Icon'
import { disambiguateInstanceLabels } from '../instanceLabels'
import {
  MEMORY_ITEM_ID,
  SCORE_ITEM_ID,
  orderTopbarItems,
  pluginItemId,
  type TopbarItem,
} from './topbarLayout'

/**
 * 顶栏编辑抽屉。
 *
 * 顶栏只有一行、横向空间窄，卡片一多就难以精确拖动；这里把排序搬到纵向列表：
 * 一行一张卡，按插件连续分组，拖动即保存，顶栏实时跟着变。
 *
 * 固定项单独置顶且不参与拖动，隐藏项半透明但保留位置。
 */
export function TopbarEditDrawer({
  items,
  cardById,
  score,
  onMove,
  onPin,
  onHide,
  onClose,
  dock = 'floating',
}: {
  items: TopbarItem[]
  cardById: Map<string, PluginHeaderCardDto>
  score: number | null
  onMove: (fromId: string, toId: string) => void
  onPin: (id: string) => void
  onHide: (id: string) => void
  onClose: () => void
  /** floating：桌面窗口顶栏下方浮层；top：移动端抽屉内嵌在卡片区下方 */
  dock?: 'floating' | 'top'
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const ordered = orderTopbarItems(items)
  const pinned = ordered.filter((item) => item.pinned)
  const rest = ordered.filter((item) => !item.pinned)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
  )

  // 同一插件多账号时，在行内补账号标签；分组标题已经给了插件名
  const accountByItem = new Map<string, string>()
  const byPlugin = new Map<string, PluginHeaderCardDto[]>()
  for (const card of cardById.values()) {
    const list = byPlugin.get(card.pluginId) ?? []
    list.push(card)
    byPlugin.set(card.pluginId, list)
  }
  for (const list of byPlugin.values()) {
    const instanceIds = [...new Set(list.map((card) => card.instanceId ?? ''))]
    if (instanceIds.length < 2) continue
    const labels = disambiguateInstanceLabels(
      instanceIds.map(
        (instanceId) =>
          list.find((card) => (card.instanceId ?? '') === instanceId)?.instanceLabel ||
          '默认账号',
      ),
    )
    for (const card of list) {
      accountByItem.set(
        pluginItemId(card.pluginId, card.cardId, card.instanceId),
        labels[instanceIds.indexOf(card.instanceId ?? '')],
      )
    }
  }

  useEffect(() => {
    // 内嵌在移动端抽屉里时，点外部即关闭会与抽屉内的其它操作打架，只保留 Esc 关闭
    if (dock === 'top') {
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') onClose()
      }
      document.addEventListener('keydown', onKey)
      return () => document.removeEventListener('keydown', onKey)
    }
    const close = (event: PointerEvent) => {
      if (panelRef.current?.contains(event.target as Node)) return
      const target = event.target as Element | null
      // 顶栏编辑按钮自己负责开关，避免点一下又被这里关掉
      if (target?.closest('[data-topbar-edit]')) return
      onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose, dock])

  function handleDragEnd(event: DragEndEvent) {
    if (event.over) onMove(String(event.active.id), String(event.over.id))
  }

  function labelOf(item: TopbarItem): string {
    if (item.id === MEMORY_ITEM_ID) return '内存占用'
    if (item.id === SCORE_ITEM_ID) return '今日得分'
    const card = cardById.get(item.id)
    return card?.title ?? item.id
  }

  function valueOf(item: TopbarItem): string {
    if (item.id === MEMORY_ITEM_ID) return '点击回收工作集'
    if (item.id === SCORE_ITEM_ID) return `${score ?? '--'} 分`
    const card = cardById.get(item.id)
    return card ? `${card.value}${card.caption ?? ''}` : ''
  }

  function iconOf(item: TopbarItem): string {
    if (item.id === MEMORY_ITEM_ID) return 'memory'
    if (item.id === SCORE_ITEM_ID) return 'star'
    return cardById.get(item.id)?.icon ?? 'dot'
  }

  function renderRow(item: TopbarItem, sortable: boolean) {
    return (
      <DrawerRow
        key={item.id}
        id={item.id}
        sortable={sortable}
        pinned={item.pinned}
        hidden={item.hidden}
        icon={iconOf(item)}
        label={labelOf(item)}
        account={accountByItem.get(item.id) ?? ''}
        value={valueOf(item)}
        onPin={() => onPin(item.id)}
        onHide={() => onHide(item.id)}
      />
    )
  }

  // 相邻同插件合成一组，保证分组标题与真实顺序一致
  const groups: { key: string; title: string; items: TopbarItem[] }[] = []
  for (const item of rest) {
    const card = cardById.get(item.id)
    const key = card?.pluginId ?? 'system'
    const title = card?.pluginName || (key === 'system' ? '系统' : '插件')
    const last = groups[groups.length - 1]
    if (last && last.key === key) last.items.push(item)
    else groups.push({ key, title, items: [item] })
  }

  // 挂到 body：顶栏 header 的层叠上下文会被主内容区盖住
  return createPortal(
    <div
      ref={panelRef}
      className={`lb-topbar-drawer${dock === 'top' ? ' lb-topbar-drawer-docked' : ''}`}
      role="dialog"
      aria-label="编辑顶栏卡片"
    >
      <div className="lb-topbar-drawer-head">
        <span className="lb-topbar-drawer-title">编辑顶栏卡片</span>
        <span className="lb-topbar-drawer-hint">拖动排序 · 固定后置顶且不参与拖动</span>
        <button type="button" className="lb-topbar-drawer-done" onClick={onClose}>
          完成
        </button>
      </div>
      <div className="lb-topbar-drawer-list">
        {pinned.length > 0 && (
          <div className="lb-topbar-drawer-section">
            <div className="lb-topbar-drawer-section-title">已固定</div>
            {pinned.map((item) => renderRow(item, false))}
          </div>
        )}
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext
            items={rest.map((item) => item.id)}
            strategy={verticalListSortingStrategy}
          >
            {groups.map((group) => (
              <div key={`${group.key}:${group.items[0]?.id}`} className="lb-topbar-drawer-section">
                <div className="lb-topbar-drawer-section-title">{group.title}</div>
                {group.items.map((item) => renderRow(item, true))}
              </div>
            ))}
          </SortableContext>
        </DndContext>
      </div>
    </div>,
    document.body,
  )
}

function DrawerRow({
  id,
  sortable,
  pinned,
  hidden,
  icon,
  label,
  account,
  value,
  onPin,
  onHide,
}: {
  id: string
  sortable: boolean
  pinned: boolean
  hidden: boolean
  icon: string
  label: string
  account: string
  value: string
  onPin: () => void
  onHide: () => void
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: !sortable,
  })

  return (
    <div
      ref={setNodeRef}
      className={`lb-topbar-drawer-row${pinned ? ' lb-topbar-drawer-row-pinned' : ''}${
        hidden ? ' lb-topbar-drawer-row-hidden' : ''
      }${isDragging ? ' lb-topbar-drawer-row-dragging' : ''}`}
      style={{
        transform: transform ? `translate3d(0, ${transform.y}px, 0)` : undefined,
        transition: transition ?? undefined,
      }}
      title={sortable ? '拖动排序' : '已固定，不参与拖动'}
      {...(sortable ? (listeners ?? {}) : {})}
    >
      <Icon name={isIconName(icon) ? icon : 'dot'} size={14} className="lb-topbar-card-icon" />
      <span className="lb-topbar-drawer-row-title">{label}</span>
      {account && <span className="lb-topbar-drawer-row-account">{account}</span>}
      {value && <span className="lb-topbar-drawer-row-value">{value}</span>}
      <button
        type="button"
        className={`lb-topbar-tool${pinned ? ' lb-topbar-tool-active' : ''}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onPin}
        title={pinned ? '取消固定' : '固定到最前'}
        aria-label={pinned ? '取消固定' : '固定到最前'}
      >
        <Icon name="bookmark" size={13} />
      </button>
      <button
        type="button"
        className="lb-topbar-tool"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onHide}
        title={hidden ? '显示' : '隐藏'}
        aria-label={hidden ? '显示' : '隐藏'}
      >
        <Icon name="eye" size={13} />
      </button>
    </div>
  )
}
