import { useCallback, useEffect, useState } from 'react'
import { Card, PageTitle } from '../components/Card'
import { bridge } from '../bridge'
import { useCapability, useCapabilities, type CapabilityState } from '../bridge/capabilities'
import type { NoticeDebugPageDto, NoticeMatchResultDto, NoticeRawDto } from '../bridge/types'
import { useRules } from '../store/rules'

/** 时间格式化：与 Compose 调试页一致，精确到秒 */
function formatTime(epochMillis: number): string {
  return new Date(epochMillis).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

/** 通道状态文案：能力快照是唯一判定来源（D10），不再按平台名猜 */
function channelLabel(state: CapabilityState): { text: string; granted: boolean; missing: boolean } {
  switch (state) {
    case 'available':
      return { text: '已授权', granted: true, missing: false }
    case 'permission_required':
      return { text: '未授权', granted: false, missing: false }
    case 'degraded':
      return { text: '可用但受限', granted: true, missing: false }
    default:
      return { text: '当前平台无此能力', granted: false, missing: true }
  }
}

/**
 * 通知源调试页（1.2）。
 *
 * 对照 Android 原 `NoticeDebugScreen`：采集通道授权 → 原始流水 → 匹配测试。
 * 规则 CRUD 仍在规则页，避免同一个「规则」有两个编辑入口。
 */
export function NoticePage() {
  const noticeState = useCapability('notice.listen')
  const accessibilityState = useCapability('automation.accessibility')
  const refreshCapabilities = useCapabilities((s) => s.load)
  const rulesData = useRules((s) => s.data)
  const rulesReady = useRules((s) => s.ready)
  const loadRules = useRules((s) => s.load)

  const [data, setData] = useState<NoticeDebugPageDto | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [samplePackage, setSamplePackage] = useState('')
  const [sampleContent, setSampleContent] = useState('')
  const [matchResult, setMatchResult] = useState<NoticeMatchResultDto | null>(null)

  const reload = useCallback(async () => {
    setLoadError(null)
    try {
      const page = await bridge.call('notice.debug.page', { limit: 30 })
      setData(page)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    }
  }, [])

  useEffect(() => {
    void reload()
    void loadRules()
  }, [reload, loadRules])

  async function act(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setLoadError(null)
    setNotice(null)
    try {
      await action()
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  function handleOpenSetting(key: string) {
    void bridge.call('app.native.open', { key }).catch(() => undefined)
  }

  async function handleClearRaws() {
    await act(async () => {
      const ok = await bridge.call('notice.raw.clear', undefined)
      if (!ok) throw new Error('清空流水失败')
      await reload()
      setNotice('已清空原始流水')
    })
  }

  async function handleRecheck() {
    await act(async () => {
      await Promise.all([reload(), refreshCapabilities(), loadRules()])
      setNotice('已重新检测授权状态')
    })
  }

  async function handleTest() {
    const trimmed = sampleContent
    if (!samplePackage) {
      setMatchResult({
        packageName: samplePackage,
        content: trimmed,
        matchedSources: [],
        message: '先选择要测试的应用',
      })
      return
    }
    await act(async () => {
      const result = await bridge.call('notice.match.test', {
        packageName: samplePackage,
        content: trimmed,
      })
      setMatchResult(result)
    })
  }

  const packages = (rulesData?.groups ?? [])
    .map((group) => group.packageName)
    .filter((name) => name.trim().length > 0)

  const listener = channelLabel(noticeState)
  const accessibility = channelLabel(accessibilityState)

  return (
    <div>
      <PageTitle>通知源</PageTitle>
      <div className="lb-card-muted" style={{ marginBottom: 12 }}>
        抓到的内容都会照实记在流水里（含未命中的）。规则调不准时，把原文粘贴到匹配测试逐条试。
      </div>

      {loadError && <div className="lb-form-error" style={{ marginBottom: 12 }}>{loadError}</div>}
      {notice && (
        <div className="lb-card-muted" style={{ marginBottom: 12 }}>{notice}</div>
      )}

      <Card>
        <div style={{ fontWeight: 600, marginBottom: 8 }}>采集通道</div>
        <ChannelRow
          title="通知使用权"
          hint="抓应用推送到通知栏的内容"
          state={listener}
          onOpen={() => handleOpenSetting('notice_listener')}
        />
        <ChannelRow
          title="无障碍（读屏）"
          hint="抓只在应用界面内显示的提示，如打卡成功"
          state={accessibility}
          onOpen={() => handleOpenSetting('accessibility')}
        />
        <div style={{ marginTop: 10 }}>
          <button className="lb-btn" disabled={busy} onClick={() => void handleRecheck()}>
            重新检测
          </button>
        </div>
      </Card>

      <Card>
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
          <div style={{ flex: 1, fontWeight: 600 }}>原始流水</div>
          <span className="lb-card-muted">最近 {data?.raws.length ?? 0} 条</span>
        </div>
        {!data || data.raws.length === 0 ? (
          <div className="lb-card-muted">暂无记录。两条通道开启后，应用推送会出现在这里。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {data.raws.map((raw, index) => (
              <RawRow key={`${raw.postedAt}-${index}`} raw={raw} />
            ))}
          </div>
        )}
        <div style={{ marginTop: 10 }}>
          <button
            className="lb-btn"
            disabled={busy || !data || data.raws.length === 0}
            onClick={() => void handleClearRaws()}
          >
            清空流水
          </button>
        </div>
      </Card>

      <Card>
        <div style={{ fontWeight: 600, marginBottom: 8 }}>匹配测试</div>
        <div className="lb-card-muted" style={{ marginBottom: 8 }}>
          把流水里的原文粘贴到下面，验证规则会不会命中。不写库。
        </div>
        {!rulesReady ? (
          <div className="lb-card-muted">正在读取规则…</div>
        ) : packages.length === 0 ? (
          <div className="lb-card-muted">先新增一条规则再测试。</div>
        ) : (
          <>
            <select
              className="lb-input"
              value={samplePackage}
              onChange={(event) => {
                setSamplePackage(event.target.value)
                setMatchResult(null)
              }}
            >
              <option value="">选择要测试的应用</option>
              {packages.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <textarea
              className="lb-input"
              style={{ width: '100%', minHeight: 80, marginTop: 8 }}
              placeholder="粘贴要测试的文本"
              value={sampleContent}
              onChange={(event) => {
                setSampleContent(event.target.value)
                setMatchResult(null)
              }}
            />
            <div style={{ marginTop: 8 }}>
              <button
                className="lb-btn lb-btn-primary"
                disabled={busy || !samplePackage}
                onClick={() => void handleTest()}
              >
                测试匹配
              </button>
            </div>
            {matchResult && (
              <div
                style={{
                  marginTop: 8,
                  color: matchResult.matchedSources.length > 0 ? 'var(--primary)' : 'var(--error)',
                }}
              >
                {matchResult.message}
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  )
}

function ChannelRow({
  title,
  hint,
  state,
  onOpen,
}: {
  title: string
  hint: string
  state: { text: string; granted: boolean; missing: boolean }
  onOpen: () => void
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 8 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, color: state.granted ? undefined : 'var(--error)' }}>
          {title}：{state.text}
        </div>
        <div className="lb-card-muted">{hint}</div>
      </div>
      {!state.granted && !state.missing && (
        <button className="lb-btn" onClick={onOpen}>
          去授权
        </button>
      )}
    </div>
  )
}

function RawRow({ raw }: { raw: NoticeRawDto }) {
  const matched = raw.matchedSources.trim().length > 0
  return (
    <div style={{ paddingTop: 8, borderTop: '1px solid var(--outline-variant)' }}>
      <div style={{ display: 'flex', gap: 10 }}>
        <span style={{ flex: 1, fontSize: 12, fontWeight: 550 }}>
          {raw.packageName.split('.').pop() || raw.packageName}
        </span>
        <span className="lb-card-muted">{formatTime(raw.postedAt)}</span>
      </div>
      {raw.title && <div style={{ fontSize: 13 }}>{raw.title}</div>}
      {raw.text && (
        <div className="lb-card-muted" style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
          {raw.text}
        </div>
      )}
      <div style={{ fontSize: 12, color: matched ? 'var(--primary)' : 'var(--error)' }}>
        {matched ? `已命中：${raw.matchedSources}` : '未命中'}
      </div>
    </div>
  )
}
