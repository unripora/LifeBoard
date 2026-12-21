import { createContext, useContext } from 'react'
import type { PanelTabDto } from '../../bridge/types'
import type { TodoActions } from './PanelCards'

/**
 * 面板网格的页面级能力：错误提示、弹窗入口、任务动作。
 *
 * 单独放 Context 是为了让卡片内容只依赖稳定的值：这些回调在页签生命周期内不变，
 * 拖动/缩放时不会因为父组件重渲染而带着整卡一起重渲染。
 */
export interface PanelActionsValue {
  /** 统一的忙碌/错误兜底：返回 false 视为失败并展示 failMessage */
  run: (action: () => Promise<boolean>, failMessage: string) => void
  todoActions: TodoActions
  reevaluate: () => void
  openSourceHealth: (actionKey: string) => void
  refreshHealth: () => void
  openChartConfig: (cardId: string) => void
  openRebind: (cardId: string) => void
}

/** 编辑态开关：只在「编辑布局 / 完成」与忙碌状态变化时更新 */
export interface PanelEditValue {
  editing: boolean
  busy: boolean
  /** 跨页签移动的目标页签 */
  targets: PanelTabDto[]
}

/** 插件卡自适应：按内容像素高度调整所在网格项的行数 */
export interface PanelFitValue {
  fitToContent: (cardId: string, contentHeight: number) => void
}

/** 叠放卡堆成员在网格中的显示信息：每叠只由锚点格里渲染一个 PanelStack。 */
export interface PanelStackMemberView {
  stackId: string
  /** 叠内顺序：cards[0] 为当前顶卡 */
  cards: string[]
  /** 本页叠放锚点（仍以普通网格项显示这个格） */
  primaryCardId: string
}

/**
 * 叠放（海报墙）上下文：只给网格卡片内部的叠放池用。
 * `stacks` 是当前页签的叠放表（成员顺序），`detach` 供编辑态拆分单卡。
 */
export interface PanelStackValue {
  stacks: { id: string; baseCardId: string; cards: string[] }[]
  members: Map<string, PanelStackMemberView>
  detach?: (cardId: string) => void
  /** 编辑态：长按一个已叠卡组打开成员弹窗 */
  openStack?: (cardId: string) => void
}

export const PanelActionsContext = createContext<PanelActionsValue | null>(null)
export const PanelEditContext = createContext<PanelEditValue | null>(null)
export const PanelFitContext = createContext<PanelFitValue | null>(null)
export const PanelStackContext = createContext<PanelStackValue | null>(null)

export function usePanelStack(): PanelStackValue | null {
  return useContext(PanelStackContext)
}

export function usePanelActions(): PanelActionsValue {
  const value = useContext(PanelActionsContext)
  if (!value) throw new Error('usePanelActions 必须在 PanelGrid 内使用')
  return value
}

export function usePanelEdit(): PanelEditValue {
  const value = useContext(PanelEditContext)
  if (!value) throw new Error('usePanelEdit 必须在 PanelGrid 内使用')
  return value
}

export function usePanelFit(): PanelFitValue {
  const value = useContext(PanelFitContext)
  if (!value) throw new Error('usePanelFit 必须在 PanelGrid 内使用')
  return value
}
