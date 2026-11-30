import { type CSSProperties, type ReactNode } from 'react'
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DraggableAttributes,
  type DraggableSyntheticListeners,
} from '@dnd-kit/core'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'

/**
 * 可拖拽的竖排列表（U1）。
 *
 * 页签管理与插件详情的区块顺序都用它，避免两处各写一遍 dnd-kit 样板。
 *
 * ## 只绑把手，不绑整行
 *
 * 行内有输入框与按钮：把 listeners 铺到整行会让输入框无法选中文字、
 * 按钮点击被传感器抢先。所以由调用方渲染一个把手，把 [SortableHandle]
 * 展开上去即可。
 *
 * ## 不引入 DragOverlay
 *
 * 列表项很轻（一行文字 + 输入框），原项降低透明度已经足够指示位置；
 * 用 overlay 反而会克隆节点、抢走输入框焦点。
 */
export interface SortableHandle {
  ref: (node: HTMLElement | null) => void
  attributes: DraggableAttributes
  listeners: DraggableSyntheticListeners | undefined
}

interface SortableListProps<T extends { id: string }> {
  items: T[]
  disabled?: boolean
  /** 拖动结束后回调目标下标（已保证 from !== to） */
  onMove: (from: number, to: number) => void
  /** 拖动开始/结束，弹窗用它守卫「点遮罩关闭」 */
  onDraggingChange?: (dragging: boolean) => void
  renderItem: (item: T, handle: SortableHandle) => ReactNode
}

export function SortableList<T extends { id: string }>({
  items,
  disabled = false,
  onMove,
  onDraggingChange,
  renderItem,
}: SortableListProps<T>) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  )

  function handleDragEnd(event: DragEndEvent) {
    onDraggingChange?.(false)
    const from = items.findIndex((item) => item.id === event.active.id)
    const to = items.findIndex((item) => item.id === event.over?.id)
    if (from < 0 || to < 0 || from === to) return
    onMove(from, to)
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={() => onDraggingChange?.(true)}
      onDragEnd={handleDragEnd}
      onDragCancel={() => onDraggingChange?.(false)}
    >
      <SortableContext items={items.map((item) => item.id)} strategy={verticalListSortingStrategy}>
        {items.map((item) => (
          <SortableRow
            key={item.id}
            id={item.id}
            disabled={disabled}
            render={(handle) => renderItem(item, handle)}
          />
        ))}
      </SortableContext>
    </DndContext>
  )
}

/** 单行：负责 transform 与拖拽态样式，子节点只拿到把手 */
function SortableRow({
  id,
  disabled,
  render,
}: {
  id: string
  disabled: boolean
  render: (handle: SortableHandle) => ReactNode
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled })

  const style: CSSProperties = {
    transform: transform
      ? `translate3d(${transform.x}px, ${transform.y}px, 0)`
      : undefined,
    transition: transition ?? undefined,
    opacity: isDragging ? 0.55 : 1,
    position: 'relative',
    zIndex: isDragging ? 1 : undefined,
  }

  return (
    <div ref={setNodeRef} style={style}>
      {render({ ref: setActivatorNodeRef, attributes, listeners })}
    </div>
  )
}

/** 拖拽把手：调用方把它挂到某个按钮/图标上 */
export function DragHandle(props: SortableHandle & { label?: string }) {
  const { ref, attributes, listeners, label = '拖动排序' } = props
  return (
    <button
      ref={ref}
      type="button"
      className="lb-drag-handle"
      aria-label={label}
      title={label}
      {...attributes}
      {...listeners}
    >
      ⠿
    </button>
  )
}
