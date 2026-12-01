import { useEffect, useState, type ReactNode } from 'react'
import type { ColorPaletteName, ThemeMode } from '../bridge/types'
import { bridge } from '../bridge'
import { useCapability } from '../bridge/capabilities'
import { Card, PageTitle } from '../components/Card'
import { AboutPanel } from '../components/settings/AboutPanel'
import { CollectionPanel } from '../components/settings/CollectionPanel'
import { LogPanel } from '../components/settings/LogPanel'
import { ProxyPanel } from '../components/settings/ProxyPanel'
import { SystemPanel } from '../components/settings/SystemPanel'
import { useAppearance } from '../store/appearance'

const MODE_LABELS: Record<ThemeMode, string> = {
  SYSTEM: '跟随系统',
  LIGHT: '白天',
  DARK: '黑夜',
}

const PALETTE_LABELS: Record<ColorPaletteName, string> = {
  STARRY_NIGHT: '星月夜',
  WATER_LILIES: '睡莲',
  SUNRISE: '日出印象',
}

type SettingsSubPage = 'root' | 'collection' | 'system' | 'proxy' | 'about' | 'logs'

/**
 * 设置页（M5d）。
 *
 * 根页只放入口与外观；采集、关于、日志是页内子页——它们不属于用户会长期
 * 停留的地方，往顶部导航里塞会让页签越用越长。外观部分自 M4 起已与
 * `settings.get/set` 联动，本次不动。
 */
export function SettingsPage() {
  const { mode, palette, setMode, setPalette, error: appearanceError, clearError } = useAppearance()
  const [subPage, setSubPage] = useState<SettingsSubPage>('root')
  // 写设置失败的提示（代理、界面版本）；外观的错误由 appearance store 自己记录
  const [saveError, setSaveError] = useState<string | null>(null)
  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
  // 只有 Android 保留 Compose 回滚壳；桌面/无头没有这个入口（D10）
  const rollbackAvailable = useCapability('ui_shell.composeRollback') === 'available'
  // 界面壳偏好（M10）：null 表示还在读；默认 web
  const [uiShell, setUiShell] = useState<string | null>(null)

  useEffect(() => {
    if (!rollbackAvailable) return
    void bridge
      .call('settings.get', { key: 'ui_shell' })
      .then((value) => setUiShell(value ?? 'web'))
      .catch(() => setUiShell('web'))
  }, [rollbackAvailable])

  // 以下写操作都是「落库成功才改界面」，失败时界面保持原值，只需给出提示
  async function chooseShell(value: string) {
    setSaveError(null)
    try {
      await bridge.call('settings.set', { key: 'ui_shell', value })
      setUiShell(value)
    } catch (error) {
      setSaveError(`保存界面版本失败：${errorText(error)}`)
    }
  }

  // 插件采集的出站代理：跟随系统 / 直连 / 手动。
  // 代理软件关闭后残留的 HTTP_PROXY 环境变量会让采集全部 10061，所以给用户一个显式开关。
  const [proxyMode, setProxyMode] = useState('system')
  const [proxyUrl, setProxyUrl] = useState('')

  useEffect(() => {
    void Promise.all([
      bridge.call('settings.get', { key: 'proxy_mode' }),
      bridge.call('settings.get', { key: 'proxy_url' }),
    ])
      .then(([mode, url]) => {
        setProxyMode(mode && mode.trim() ? mode : 'system')
        setProxyUrl(url ?? '')
      })
      .catch(() => {
        /* 读不到就保持默认：跟随系统 */
      })
  }, [])

  async function chooseProxyMode(value: string) {
    setSaveError(null)
    try {
      await bridge.call('settings.set', { key: 'proxy_mode', value })
      setProxyMode(value)
    } catch (error) {
      setSaveError(`保存代理模式失败：${errorText(error)}`)
    }
  }

  async function saveProxyUrl() {
    setSaveError(null)
    try {
      await bridge.call('settings.set', { key: 'proxy_url', value: proxyUrl.trim() })
    } catch (error) {
      setSaveError(`保存代理地址失败：${errorText(error)}`)
    }
  }

  if (subPage === 'collection') return <CollectionPanel onBack={() => setSubPage('root')} />
  if (subPage === 'system') return <SystemPanel onBack={() => setSubPage('root')} />
  if (subPage === 'proxy') return <ProxyPanel onBack={() => setSubPage('root')} />
  if (subPage === 'about') return <AboutPanel onBack={() => setSubPage('root')} />
  if (subPage === 'logs') return <LogPanel onBack={() => setSubPage('root')} />

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <PageTitle>设置</PageTitle>

      {(saveError || appearanceError) && (
        <div className="lb-toast" role="alert">
          <span>{saveError ?? appearanceError}</span>
          <button
            className="lb-btn lb-btn-ghost"
            onClick={() => {
              setSaveError(null)
              clearError()
            }}
          >
            知道了
          </button>
        </div>
      )}

      <Card>
        <Entry
          title="数据采集"
          hint="自动刷新周期与灭屏暂停。插件没更新数据时，多半先要看这里。"
          onClick={() => setSubPage('collection')}
        />
        <Entry
          title="系统能力"
          hint="通知、通知使用权、无障碍读屏与 LSPosed 的授权状态；缺哪项会写清怎么开。"
          onClick={() => setSubPage('system')}
        />
        <Entry
          title="插件网络代理"
          hint="插件网页直连本机端口的入口；默认只允许本机，可改绑局域网。"
          onClick={() => setSubPage('proxy')}
        />
        <Entry
          title="关于"
          hint="应用图标、版本号与运行环境。反馈问题时先说版本号，能省掉一轮来回确认。"
          onClick={() => setSubPage('about')}
        />
        <Entry
          title="运行日志"
          hint="插件没加载、数据没刷新时，先看这里。日志存在本机，可以按级别筛、搜索、导出。"
          onClick={() => setSubPage('logs')}
        />
      </Card>

      <Card>
        <SectionTitle>网络代理</SectionTitle>
        <p className="lb-hint">
          插件采集数据时的出站代理（桌面端生效）。选择后<strong>下一个请求</strong>即生效，不用重启。
        </p>
        <Chips>
          <Chip selected={proxyMode === 'system'} onClick={() => void chooseProxyMode('system')}>
            跟随系统
          </Chip>
          <Chip selected={proxyMode === 'off'} onClick={() => void chooseProxyMode('off')}>
            直连
          </Chip>
          <Chip selected={proxyMode === 'manual'} onClick={() => void chooseProxyMode('manual')}>
            手动
          </Chip>
        </Chips>
        <p className="lb-hint" style={{ marginTop: 8 }}>
          跟随系统：实时读取 Windows 系统代理，系统代理关闭时直连；直连：忽略系统代理与
          HTTP_PROXY 环境变量；手动：填写 http://host:port。
        </p>
        {proxyMode === 'manual' && (
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <input
              className="lb-input"
              style={{ flex: 1 }}
              value={proxyUrl}
              placeholder="http://127.0.0.1:7890"
              onChange={(event) => setProxyUrl(event.target.value)}
            />
            <button className="lb-btn lb-btn-primary" onClick={() => void saveProxyUrl()}>
              保存
            </button>
          </div>
        )}
      </Card>

      {rollbackAvailable && (
        <Card>
          <SectionTitle>界面版本</SectionTitle>
          <p className="lb-hint">
            切换后<strong>下次启动</strong>生效，当前窗口不会热切换。Compose 界面保留一个版本用于回滚，
            稳定后再移除。
          </p>
          <Chips>
            <Chip selected={uiShell !== 'compose'} onClick={() => void chooseShell('web')}>
              Web 界面（推荐）
            </Chip>
            <Chip selected={uiShell === 'compose'} onClick={() => void chooseShell('compose')}>
              Compose 界面（回滚）
            </Chip>
          </Chips>
        </Card>
      )}

      <Card>
        <SectionTitle>明暗模式</SectionTitle>
        <p className="lb-hint">
          不跟随系统也没问题：应用自带完整的深色配色，不会出现系统强制深色导致字看不清的情况。
        </p>
        <Chips>
          {(Object.keys(MODE_LABELS) as ThemeMode[]).map((option) => (
            <Chip key={option} selected={mode === option} onClick={() => setMode(option)}>
              {MODE_LABELS[option]}
            </Chip>
          ))}
        </Chips>
      </Card>

      <Card>
        <SectionTitle>色系</SectionTitle>
        <p className="lb-hint">全局生效：主色、背景、卡片与图表一起变化。</p>
        <Chips>
          {(Object.keys(PALETTE_LABELS) as ColorPaletteName[]).map((option) => (
            <Chip key={option} selected={palette === option} onClick={() => setPalette(option)}>
              {PALETTE_LABELS[option]}
            </Chip>
          ))}
        </Chips>
      </Card>
    </div>
  )
}

/** 子页入口行：标题 + 说明 + 右侧箭头 */
function Entry({ title, hint, onClick }: { title: string; hint: string; onClick: () => void }) {
  return (
    <button className="lb-settings-entry" onClick={onClick}>
      <span className="lb-settings-entry-main">
        <span className="lb-settings-entry-title">{title}</span>
        <span className="lb-hint">{hint}</span>
      </span>
      <span className="lb-settings-entry-arrow">›</span>
    </button>
  )
}

function SectionTitle({ children }: { children: ReactNode }) {
  return <div style={{ fontWeight: 600, marginBottom: 6 }}>{children}</div>
}

function Chips({ children }: { children: ReactNode }) {
  return <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>{children}</div>
}

function Chip({
  selected,
  onClick,
  children,
}: {
  selected: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      className={selected ? 'lb-btn lb-btn-primary' : 'lb-btn'}
      onClick={onClick}
      style={{ borderRadius: 'var(--radius-pill)' }}
    >
      {children}
    </button>
  )
}
