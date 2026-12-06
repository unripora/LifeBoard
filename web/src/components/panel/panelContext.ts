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

export const PanelActionsContext = createContext<PanelActionsValue | null>(null)
export const PanelEditContext = createContext<PanelEditValue | null>(null)
export const PanelFitContext = createContext<PanelFitValue | null>(null)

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
