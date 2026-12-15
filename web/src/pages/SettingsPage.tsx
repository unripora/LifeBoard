import { useEffect, useRef, useState, type ReactNode } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import type { ThemeMode } from '../bridge/types'
import { bridge } from '../bridge'
import { useCapability } from '../bridge/capabilities'
import { Card, PageTitle } from '../components/Card'
import { AboutPanel } from '../components/settings/AboutPanel'
import { CollectionPanel } from '../components/settings/CollectionPanel'
import { CustomThemePanel } from '../components/settings/CustomThemePanel'
import { LogPanel } from '../components/settings/LogPanel'
import { NetworkProfilesPanel } from '../components/settings/NetworkProfilesPanel'
import { ProxyPanel } from '../components/settings/ProxyPanel'
import { SyncPanel } from '../components/settings/SyncPanel'
import { SystemPanel } from '../components/settings/SystemPanel'
import { useAppearance } from '../store/appearance'

const MODE_LABELS: Record<ThemeMode, string> = {
  SYSTEM: '跟随系统',
  LIGHT: '白天',
  DARK: '黑夜',
}

type SettingsSubPage = 'root' | 'collection' | 'system' | 'proxy' | 'sync' | 'about' | 'logs' | 'theme' | 'profiles'

/**
 * 设置页（M5d）。
 *
 * 根页只放入口与外观；采集、关于、日志是页内子页——它们不属于用户会长期
 * 停留的地方，往顶部导航里塞会让页签越用越长。外观部分自 M4 起已与
 * `settings.get/set` 联动，本次不动。
 */
export function SettingsPage() {
  const { mode, setMode, error: appearanceError, clearError } = useAppearance()
  const [subPage, setSubPage] = useState<SettingsSubPage>('root')
  // 写设置失败的提示（代理）；外观的错误由 appearance store 自己记录
  const [saveError, setSaveError] = useState<string | null>(null)
  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

  // 插件采集的出站代理：跟随系统 / 直连 / 手动。
  // 代理软件关闭后残留的 HTTP_PROXY 环境变量会让采集全部 10061，所以给用户一个显式开关。
  const [proxyMode, setProxyMode] = useState('system')
  const [proxyUrl, setProxyUrl] = useState('')
  const savedProxyUrl = useRef('')
  const proxyUrlSaveSeq = useRef(0)

  // 桌面关闭按钮行为：默认隐藏到托盘，可改为退出应用
  const [closeAction, setCloseAction] = useState<'hide' | 'exit'>('hide')
  const trayState = useCapability('tray')
  const isAndroid =
    !isTauri() &&
    typeof window !== 'undefined' &&
    (window as Window & { lifeboardNative?: unknown }).lifeboardNative != null
  const [headerNotificationEnabled, setHeaderNotificationEnabled] = useState(true)

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    void bridge
      .call('settings.get', { key: 'web.window.close_action' })
      .then((value) => {
        if (!cancelled) setCloseAction(value === 'exit' ? 'exit' : 'hide')
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!isAndroid) return
    let cancelled = false
    void bridge
      .call('settings.get', { key: 'android.header_notification.enabled' })
      .then((value) => {
        if (!cancelled) setHeaderNotificationEnabled(value !== 'false')
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [isAndroid])

  useEffect(() => {
    void Promise.all([
      bridge.call('settings.get', { key: 'proxy_mode' }),
      bridge.call('settings.get', { key: 'proxy_url' }),
    ])
      .then(([mode, url]) => {
        setProxyMode(mode && mode.trim() ? mode : 'system')
        const savedUrl = url ?? ''
        savedProxyUrl.current = savedUrl
        setProxyUrl(savedUrl)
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
    const requestSeq = ++proxyUrlSaveSeq.current
    const next = proxyUrl.trim()
    setSaveError(null)
    try {
      await bridge.call('settings.set', { key: 'proxy_url', value: next })
      if (requestSeq === proxyUrlSaveSeq.current) {
        savedProxyUrl.current = next
        setProxyUrl(next)
      }
    } catch (error) {
      if (requestSeq === proxyUrlSaveSeq.current) {
        setProxyUrl(savedProxyUrl.current)
        setSaveError(`保存代理地址失败：${errorText(error)}`)
      }
    }
  }

  async function chooseCloseAction(value: 'hide' | 'exit') {
    const previous = closeAction
    setSaveError(null)
    setCloseAction(value)
    try {
      await bridge.call('settings.set', { key: 'web.window.close_action', value })
    } catch (error) {
      setCloseAction(previous)
      setSaveError(`保存窗口关闭行为失败：${errorText(error)}`)
    }
  }

  async function chooseHeaderNotification(enabled: boolean) {
    const previous = headerNotificationEnabled
    setSaveError(null)
    setHeaderNotificationEnabled(enabled)
    try {
      await bridge.call('settings.set', {
        key: 'android.header_notification.enabled',
        value: enabled ? 'true' : 'false',
      })
      await bridge.call('app.statusNotification.set', { enabled })
    } catch (error) {
      setHeaderNotificationEnabled(previous)
      setSaveError(`保存常驻通知设置失败：${errorText(error)}`)
    }
  }

  if (subPage === 'collection') return <CollectionPanel onBack={() => setSubPage('root')} />
  if (subPage === 'system') return <SystemPanel onBack={() => setSubPage('root')} />
  if (subPage === 'profiles') return <NetworkProfilesPanel onBack={() => setSubPage('root')} />
  if (subPage === 'proxy') return <ProxyPanel onBack={() => setSubPage('root')} />
  if (subPage === 'sync') return <SyncPanel onBack={() => setSubPage('root')} />
  if (subPage === 'about') return <AboutPanel onBack={() => setSubPage('root')} />
  if (subPage === 'logs') return <LogPanel onBack={() => setSubPage('root')} />
  if (subPage === 'theme') return <CustomThemePanel onBack={() => setSubPage('root')} />

  return (
    <div className="lb-stack">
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
          title="插件 HTTP 网络方案"
          hint="管理直连、Cloudflare DoH 和代理方案。可指定默认方案，也可在插件设置中单独选择。"
          onClick={() => setSubPage('profiles')}
        />
        <Entry
          title="插件网络代理"
          hint="插件网页直连本机端口的入口；默认只允许本机，可改绑局域网。"
          onClick={() => setSubPage('proxy')}
        />
        {(isTauri() || isAndroid) && (
          <Entry
            title="多设备同步"
            hint="手机与电脑之间同步任务、打卡与面板布局；支持坚果云/群晖等 WebDAV。"
            onClick={() => setSubPage('sync')}
          />
        )}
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
          桌面端的旧出站代理设置。插件 HTTP 请求未指定方案或选择「沿用旧设置」时使用。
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
        <p className="lb-hint lb-mt-2">
          跟随系统：实时读取 Windows 系统代理，系统代理关闭时直连；直连：忽略系统代理与
          HTTP_PROXY 环境变量；手动：填写 http://host:port。
        </p>
        {proxyMode === 'manual' && (
          <div className="lb-row lb-mt-2">
            <input
              className="lb-input lb-grow"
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

      {isTauri() && (
        <Card>
          <SectionTitle>桌面窗口</SectionTitle>
          <p className="lb-hint">
            自绘标题栏的关闭按钮行为。隐藏到托盘后，可从系统托盘图标重新打开。
          </p>
          <Chips>
            <Chip selected={closeAction === 'hide'} onClick={() => void chooseCloseAction('hide')}>
              隐藏到托盘
            </Chip>
            <Chip selected={closeAction === 'exit'} onClick={() => void chooseCloseAction('exit')}>
              退出应用
            </Chip>
          </Chips>
          {trayState !== 'available' && (
            <p className="lb-hint lb-mt-2">
              当前未检测到托盘。「隐藏到托盘」时关闭仍会直接退出。
            </p>
          )}
        </Card>
      )}

      {isAndroid && (
        <Card>
          <SectionTitle>常驻通知</SectionTitle>
          <p className="lb-hint">
            Android 不做顶栏，插件卡片显示在常驻通知里；前台服务同时帮助无障碍采集保持进程。
          </p>
          <Chips>
            <Chip
              selected={headerNotificationEnabled}
              onClick={() => void chooseHeaderNotification(true)}
            >
              开启
            </Chip>
            <Chip
              selected={!headerNotificationEnabled}
              onClick={() => void chooseHeaderNotification(false)}
            >
              关闭
            </Chip>
          </Chips>
          <p className="lb-hint lb-mt-2">
            关闭后通知与服务都会停止；系统通知权限被禁用时，常驻卡片不可见。
          </p>
        </Card>
      )}

      <Card>
        <Entry
          title="自定义主题"
          hint="配色与自定义 CSS 集中在这一页；调好后可以命名保存，一键切换。"
          onClick={() => setSubPage('theme')}
        />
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
  return <div className="lb-section-heading">{children}</div>
}

function Chips({ children }: { children: ReactNode }) {
  return <div className="lb-row-wrap lb-mt-2">{children}</div>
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
      className={selected ? 'lb-btn lb-btn-primary lb-btn-pill' : 'lb-btn lb-btn-pill'}
      onClick={onClick}
    >
      {children}
    </button>
  )
}
