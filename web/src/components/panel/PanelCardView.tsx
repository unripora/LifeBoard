import type {
  ChartCardDataDto,
  PanelCardDto,
  PanelOverviewDto,
} from '../../bridge/types'
import { Card } from '../Card'
import { WidgetCard } from '../../plugin-node/NodeView'
import { ChartCard } from './ChartCard'
import {
  MetricCard,
  ScoreCard,
  SourceHealthCard,
  TodoCard,
  WeekCard,
  type TodoActions,
} from './PanelCards'
import { ResourceCard } from './ResourceCard'
import { pluginWidgetConfig } from './panelGrid'

interface PanelCardViewProps {
  card: PanelCardDto
  current: PanelOverviewDto | null
  chartData?: ChartCardDataDto
  todoActions: TodoActions
  onReevaluate: () => void
  /** 数据源状态卡「去授权」（M9） */
  onOpenSourceHealth: (actionKey: string) => void
  /** 数据源状态卡「重新检测」（M9） */
  onRefreshHealth: () => void
  /** 指标卡换源（S2） */
  onChangeSource: (card: PanelCardDto) => void
}

/**
 * 单张卡片的内容分发。
 *
 * 读数同源，卡片内部自行处理「还没读完」。从 `PanelPage` 拆出来，
 * 让页面文件只保留网格与编辑态的接线。
 */
export function PanelCardView({
  card,
  current,
  chartData,
  todoActions,
  onReevaluate,
  onOpenSourceHealth,
  onRefreshHealth,
  onChangeSource,
}: PanelCardViewProps) {
  switch (card.type) {
    case 'SCORE':
      return <ScoreCard overview={current} onReevaluate={onReevaluate} />
    case 'TODO':
      return <TodoCard overview={current} actions={todoActions} />
    case 'WEEK':
      return <WeekCard scores={current?.weekScores ?? []} />
    case 'SOURCE_HEALTH':
      return (
        <SourceHealthCard
          entries={current?.brokenSources ?? []}
          loading={current == null}
          onOpen={onOpenSourceHealth}
          onRefresh={onRefreshHealth}
        />
      )
    case 'METRIC':
      return (
        <MetricCard
          reading={current?.metrics[card.cardId]}
          onChangeSource={() => onChangeSource(card)}
        />
      )
    case 'CHART':
      return <ChartCard data={chartData} />
    case 'RESOURCE':
      return <ResourceCard />
    case 'PLUGIN_WIDGET': {
      const config = pluginWidgetConfig(card)
      if (!config) {
        return (
          <Card>
            <div className="lb-form-error">插件卡片配置已损坏，请删掉后重新添加</div>
          </Card>
        )
      }
      return (
        <WidgetCard
          pluginId={config.pluginId}
          widgetId={config.widgetId}
          instanceId={config.instanceId}
        />
      )
    }
    default:
      return (
        <Card>
          <div className="lb-text-strong">未知卡片类型</div>
          <div className="lb-muted-md">{card.type}</div>
        </Card>
      )
  }
}
