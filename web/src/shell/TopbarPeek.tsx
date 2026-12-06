import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { PluginHeaderCardDto } from '../bridge/types'
import { Icon, isIconName } from '../components/Icon'
import { disambiguateInstanceLabels } from '../instanceLabels'

export interface PeekEntry {
  card: PluginHeaderCardDto
  hidden: boolean
}

/**
 * 右键状态卡片后的快速查看浮层。
 *
 * 展示该插件的**全部**卡片（包含已在顶栏隐藏的），按账号分区；隐藏项半透明并标注。
 * 只负责查看与跳转，不提供排序/固定等编辑能力。
 */
export function TopbarPeek({
  title,
  x,
  y,
  entries,
  onActivate,
  onClose,
}: {
  title: string
  x: number
  y: number
  entries: PeekEntry[]
  onActivate: (card: PluginHeaderCardDto) => void
  onClose: () => void
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  const [measured, setMeasured] = useState(false)

  // 以鼠标位置为锚点，并钳制在视口内
  useLayoutEffect(() => {
    const element = panelRef.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)),
    })
    setMeasured(true)
  }, [x, y, entries.length])

  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (panelRef.current?.contains(event.target as Node)) return
      onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])

  const sections = groupByAccount(entries)

  return createPortal(
    <div
      ref={panelRef}
      className="lb-topbar-popover lb-topbar-peek"
      role="menu"
      aria-label={`${title} 全部卡片`}
      style={{ left: pos.left, top: pos.top, visibility: measured ? 'visible' : 'hidden' }}
    >
      <div className="lb-topbar-popover-head">
        <span>{title}</span>
        <span className="lb-topbar-popover-count">{entries.length}</span>
      </div>
      {sections.map((section) => (
        <div key={section.instanceId} className="lb-topbar-popover-section">
          {sections.length > 1 && (
            <div className="lb-topbar-popover-account">{section.label}</div>
          )}
          {section.entries.map(({ card, hidden }) => (
            <button
              key={`${card.instanceId}:${card.cardId}`}
              type="button"
              role="menuitem"
              className={`lb-topbar-popover-item${hidden ? ' lb-topbar-popover-item-hidden' : ''}`}
              title={card.title}
              onClick={() => {
                onClose()
                onActivate(card)
              }}
            >
              <Icon
                name={isIconName(card.icon) ? card.icon : 'dot'}
                size={14}
                className="lb-topbar-card-icon"
              />
              <span className="lb-topbar-popover-title">{card.title}</span>
              {hidden && <span className="lb-topbar-popover-note">已隐藏</span>}
              <span className="lb-topbar-popover-value">
                {card.value}
                {card.caption ?? ''}
              </span>
            </button>
          ))}
        </div>
      ))}
    </div>,
    document.body,
  )
}

/** 按实例分组并保持原顺序；同插件重名账号追加序号 */
function groupByAccount(entries: PeekEntry[]) {
  const order: string[] = []
  const map = new Map<string, PeekEntry[]>()
  for (const entry of entries) {
    const key = entry.card.instanceId ?? ''
    if (!map.has(key)) {
      map.set(key, [])
      order.push(key)
    }
    map.get(key)?.push(entry)
  }
  const labels = disambiguateInstanceLabels(
    order.map((key) => map.get(key)?.[0]?.card.instanceLabel || '默认账号'),
  )
  return order.map((key, index) => ({
    instanceId: key,
    label: labels[index],
    entries: map.get(key) ?? [],
  }))
}
