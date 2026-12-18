import { PageTitle } from '../components/Card'
import { CollapsibleCard } from '../components/CollapsibleCard'
import { DebugPanel } from './devtools/DebugPanel'
import { NoticePanel } from './devtools/NoticePanel'
import { RemindPanel } from './devtools/RemindPanel'

/**
 * 开发与检测页：原「提醒 / 通知源 / 自检」三个页签合并而来。
 *
 * 三张卡片默认折叠，展开时才挂载面板并发起桥调用。
 */
export function DevToolsPage() {
  return (
    <div className="lb-stack">
      <PageTitle>开发与检测</PageTitle>
      <CollapsibleCard
        title="提醒"
        hint="权限状态、三档提醒测试、任务列表与执行日志。"
        defaultOpen={false}
      >
        <RemindPanel />
      </CollapsibleCard>
      <CollapsibleCard
        title="通知源"
        hint="采集通道授权、原始流水与规则匹配测试。"
        defaultOpen={false}
      >
        <NoticePanel />
      </CollapsibleCard>
      <CollapsibleCard
        title="自检"
        hint="IPC 双通道自检：主通道 ContentProvider 与兜底通道 JSONL。"
        defaultOpen={false}
      >
        <DebugPanel />
      </CollapsibleCard>
    </div>
  )
}
