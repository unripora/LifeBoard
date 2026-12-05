import { useState } from 'react'
import { useSystemUsage } from '../components/panel/useSystemUsage'
import { Icon } from '../components/Icon'

/**
 * 顶栏资源占用小卡。
 *
 * 采样比面板卡慢（5 秒）：顶栏只做概览。单击执行一次工作集回收，
 * 并短暂显示「-N MB」；编辑态下不响应点击，交给外层处理排序与开关。
 */
export function ResourceHeaderCard({ interactive = true }: { interactive?: boolean }) {
  const { usage, trimming, trim } = useSystemUsage(5000)
  const [freed, setFreed] = useState<number | null>(null)

  const total = usage?.totalMb ?? null

  async function handleClick() {
    if (!interactive || trimming) return
    const result = await trim()
    setFreed(result.freedMb)
    window.setTimeout(() => setFreed(null), 2000)
  }

  const title = !interactive
    ? '内存占用'
    : trimming
      ? '正在回收…'
      : '点击回收内存（工作集）'

  return (
    <button
      type="button"
      className="lb-topbar-card lb-topbar-card-memory"
      onClick={() => void handleClick()}
      disabled={!interactive || trimming}
      title={title}
      aria-label={total == null ? '内存占用读取中' : `内存占用 ${total} MB`}
    >
      <Icon name="metrics" size={15} className="lb-topbar-card-icon" />
      {freed != null ? (
        <span className="lb-topbar-card-delta">-{freed}</span>
      ) : (
        <span className="lb-topbar-card-value">{total == null ? '--' : total}</span>
      )}
      <span className="lb-topbar-card-caption">MB</span>
    </button>
  )
}
