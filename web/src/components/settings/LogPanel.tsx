import { useCallback, useEffect, useState } from 'react'
import { bridge } from '../../bridge'
import type { LogRecordDto } from '../../bridge/types'
import { Card } from '../Card'
import { SubPage } from './SubPage'

const PAGE_SIZE = 100

const LEVELS: { value: string | null; label: string }[] = [
  { value: null, label: '全部' },
  { value: 'DEBUG', label: '调试' },
  { value: 'INFO', label: '信息' },
  { value: 'WARN', label: '警告' },
  { value: 'ERROR', label: '错误' },
]

/**
 * 设置子页「运行日志」（M5d）。
 *
 * 级别筛选 + 关键字搜索 + 分页 + 导出 + 清空，口径对齐 `LogScreen` / `LogViewModel`。
 * 分页用「加载更多」按钮而不是滚动预取：行为可预期，验证时不必模拟滚动。
 * 导出不可用时按钮不画——不是灰掉。
 */
export function LogPanel({ onBack }: { onBack: () => void }) {
  const [records, setRecords] = useState<LogRecordDto[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [exportAvailable, setExportAvailable] = useState(false)
  const [level, setLevel] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  // 搜索防抖：每敲一个字都查一次库，记录多时会明显卡手
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query.trim()), 300)
    return () => window.clearTimeout(timer)
  }, [query])

  const fetchPage = useCallback(
    async (offset: number, append: boolean) => {
      if (append) setLoadingMore(true)
      else setLoading(true)
      try {
        const page = await bridge.call('log.page', {
          level,
          query: debounced || null,
          limit: PAGE_SIZE,
          offset,
        })
        setExportAvailable(page.exportAvailable)
        setTotal(page.total)
        setRecords((prev) => {
          if (!append) return page.records
          // 翻页期间可能有新日志插到头部，按 id 去重再拼接
          const seen = new Set(prev.map((row) => row.id))
          return [...prev, ...page.records.filter((row) => !seen.has(row.id))]
        })
        // 最后一次空页视为到底，避免「加载更多」一直挂着
        setHasMore(page.hasMore && page.records.length > 0)
      } catch {
        setMessage('读取日志失败')
      } finally {
        setLoading(false)
        setLoadingMore(false)
      }
    },
    [level, debounced],
  )

  useEffect(() => {
    void fetchPage(0, false)
  }, [fetchPage])

  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(() => setMessage(null), 2000)
    return () => window.clearTimeout(timer)
  }, [message])

  const exportLogs = async () => {
    setExporting(true)
    try {
      const result = await bridge.call('log.export', { level, query: debounced || null })
      setMessage(result.message ?? (result.ok ? '日志已导出' : '导出失败'))
    } catch {
      setMessage('导出日志失败')
    } finally {
      setExporting(false)
    }
  }

  const clearLogs = async () => {
    try {
      const result = await bridge.call('log.clear', undefined)
      setRecords([])
      setTotal(0)
      setHasMore(false)
      setMessage(result.message ?? (result.ok ? '已清空日志' : '清空失败'))
    } catch {
      setMessage('清空日志失败')
    }
  }

  return (
    <SubPage title="运行日志" onBack={onBack}>
      <Card>
        <div className="lb-log-head">
          <div>
            <div className="lb-section-heading">运行日志</div>
            <div className="lb-hint">共 {total} 条</div>
          </div>
          <div className="lb-log-actions">
            {exportAvailable && (
              <button className="lb-btn lb-btn-ghost" onClick={() => void exportLogs()} disabled={exporting}>
                {exporting ? '导出中…' : '导出'}
              </button>
            )}
            <button className="lb-btn lb-btn-ghost" onClick={() => void clearLogs()}>
              清空
            </button>
          </div>
        </div>

        <input
          className="lb-input"
          placeholder="搜索消息或来源"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />

        <div className="lb-settings-options">
          {LEVELS.map((option) => (
            <button
              key={option.label}
              className={
                'lb-settings-option' + (level === option.value ? ' lb-settings-option-active' : '')
              }
              onClick={() => setLevel(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>

        {message && <div className="lb-toast">{message}</div>}

        {loading ? (
          <p className="lb-hint">正在读取日志…</p>
        ) : records.length === 0 ? (
          <p className="lb-hint">
            {query.trim() === '' && level === null
              ? '还没有日志。应用运行时的记录会出现在这里。'
              : '没有符合条件的日志。'}
          </p>
        ) : (
          <div className="lb-log-list">
            {records.map((record) => (
              <LogRow key={record.id} record={record} />
            ))}
          </div>
        )}

        {hasMore && (
          <div className="lb-log-more">
            <button
              className="lb-btn"
              onClick={() => void fetchPage(records.length, true)}
              disabled={loadingMore}
            >
              {loadingMore ? '加载中…' : '加载更多'}
            </button>
          </div>
        )}
      </Card>
    </SubPage>
  )
}

/** 单条日志：级别用颜色区分而不是图标，给消息让出宽度 */
function LogRow({ record }: { record: LogRecordDto }) {
  const levelClass =
    record.level === 'ERROR'
      ? ' lb-log-level-error'
      : record.level === 'WARN'
        ? ' lb-log-level-warn'
        : record.level === 'DEBUG'
          ? ' lb-log-level-debug'
          : ''
  const meta = record.location ? `${record.tag}  ·  ${record.location}` : record.tag
  return (
    <div className="lb-log-row">
      <span className="lb-log-time">{formatTime(record.time)}</span>
      <span className={'lb-log-level' + levelClass}>{record.level.slice(0, 1)}</span>
      <div className="lb-log-body">
        <div className={'lb-log-message' + levelClass}>{record.message}</div>
        {meta && <div className="lb-log-meta">{meta}</div>}
      </div>
    </div>
  )
}

/** 本地时区的 `HH:mm:ss.SSS`；毫秒是排障必需，没有它看不出同秒先后 */
function formatTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number, width = 2) => String(value).padStart(width, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(
    date.getMilliseconds(),
    3,
  )}`
}
