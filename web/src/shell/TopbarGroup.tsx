import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import type { PluginHeaderCardDto } from '../bridge/types'
import { Icon, isIconName } from '../components/Icon'
import { disambiguateInstanceLabels } from '../instanceLabels'

/**
 * 顶栏「展示型卡片」的聚合入口。
 *
 * 同一插件有多张纯展示卡片（没有 `actionId` / `launch`）时合并成一个入口，
 * 点开浮层按账号分区展示全部卡片；操作型卡片不进入这里，仍留在顶栏一键触发。
 *
 * 浮层用 portal 挂到 body：顶栏卡片区是横向滚动容器，直接放在里面会被裁掉。
 */
export function TopbarGroup({
  title,
  icon,
  cards,
  interactive = true,
  onContextMenu,
  onActivate,
}: {
  title: string
  icon: string
  cards: PluginHeaderCardDto[]
  interactive?: boolean
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void
  onActivate: (card: PluginHeaderCardDto) => void
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const entryRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  // 账号分区：单账号时不显示分区标题，避免一行卡片也多一截噪音
  const sections = groupByAccount(cards)

  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      const target = event.target as Node
      if (entryRef.current?.contains(target) || panelRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // 浮层固定定位，跟随入口位置；窗口变化时重新贴合
  useLayoutEffect(() => {
    if (!open) return
    const update = () => {
      const rect = entryRef.current?.getBoundingClientRect()
      if (!rect) return
      const width = Math.min(280, window.innerWidth - 16)
      setPos({
        top: rect.bottom + 6,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
      })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [open])

  return (
    <>
      <button
        ref={entryRef}
        type="button"
        className="lb-topbar-card lb-topbar-group-entry"
        aria-haspopup="menu"
        aria-expanded={open}
        title={`${title} 共 ${cards.length} 张卡片`}
        aria-label={`${title} 共 ${cards.length} 张卡片`}
        disabled={!interactive}
        onClick={() => setOpen((value) => !value)}
        onContextMenu={(event) => {
          event.preventDefault()
          setOpen(false)
          onContextMenu?.(event)
        }}
      >
        <Icon
          name={isIconName(icon) ? icon : 'dot'}
          size={15}
          className="lb-topbar-card-icon"
        />
        <span className="lb-topbar-group-title">{title}</span>
        <span className="lb-topbar-group-badge">{cards.length}</span>
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            className="lb-topbar-popover"
            role="menu"
            aria-label={`${title} 卡片`}
            style={{ top: pos.top, left: pos.left }}
          >
            {sections.map((section) => (
              <div key={section.instanceId} className="lb-topbar-popover-section">
                {sections.length > 1 && (
                  <div className="lb-topbar-popover-account">{section.label}</div>
                )}
                {section.cards.map((card) => (
                  <button
                    key={`${card.instanceId}:${card.cardId}`}
                    type="button"
                    role="menuitem"
                    className="lb-topbar-popover-item"
                    title={card.title}
                    onClick={() => {
                      setOpen(false)
                      onActivate(card)
                    }}
                  >
                    <Icon
                      name={isIconName(card.icon) ? card.icon : 'dot'}
                      size={14}
                      className="lb-topbar-card-icon"
                    />
                    <span className="lb-topbar-popover-title">{card.title}</span>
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
        )}
    </>
  )
}

/** 按实例分组并保持原有顺序；同插件重名账号追加序号 */
function groupByAccount(cards: PluginHeaderCardDto[]) {
  const order: string[] = []
  const map = new Map<string, PluginHeaderCardDto[]>()
  for (const card of cards) {
    const key = card.instanceId ?? ''
    if (!map.has(key)) {
      map.set(key, [])
      order.push(key)
    }
    map.get(key)?.push(card)
  }
  const labels = disambiguateInstanceLabels(
    order.map((key) => map.get(key)?.[0]?.instanceLabel || '默认账号'),
  )
  return order.map((key, index) => ({
    instanceId: key,
    label: labels[index],
    cards: map.get(key) ?? [],
  }))
}
