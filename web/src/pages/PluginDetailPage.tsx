import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { PageTitle } from '../components/Card'
import { PluginLoginDialog } from '../components/PluginLoginDialog'
import { PluginSections } from '../plugin-node/PluginSections'
import { splitPluginTabs } from '../plugin-node/pluginTabs'
import { PluginFrame } from '../plugin-iframe/PluginFrame'
import { bridge } from '../bridge'
import type { PluginNodeDto, PluginWebPageDto } from '../bridge/types'
import { disambiguateInstanceLabels } from '../instanceLabels'
import { usePluginDetail } from '../store/pluginDetail'
import { usePlugins } from '../store/plugins'
import { pluginWebKey, usePluginWeb } from '../store/pluginWeb'
import { surfaceContainer } from '../surface'
import { PluginDetailSettings } from './plugin-detail/SettingsTab'

/** 树上是否有宿主托管值（会话消息/状态/输入开关）：有就需要轮询等快照 */
function nodeHasBindings(node: PluginNodeDto | null | undefined): boolean {
  if (!node) return false
  if (node.bound || node.enabledBound || node.itemsBound) return true
  if (node.type === 'chat') return true
  if (node.children?.some(nodeHasBindings)) return true
  if (node.fallback?.some(nodeHasBindings)) return true
  if (node.items?.some((row) => row.some(nodeHasBindings))) return true
  return false
}

/** 页面级页签：默认「插件」「设置」，插件声明的页签插在两者之间 */
interface DetailTab {
  key: string
  title: string
}

const PLUGIN_TAB = 'plugin'
const SETTINGS_TAB = 'settings'
const CUSTOM_TAB_PREFIX = 'plugin-tab:'

/**
 * 插件详情页（M5c-2；12-08 改为顶部信息 + 页签）。
 *
 * 顶部固定展示插件名、版本与登录信息；下方按页签分区：
 * - 「插件」：插件自己画的卡片（节点树或网页入口）；插件用 `tabs` 节点声明了
 *   页签后，没被收走的根卡片留在这里，没有剩余内容时自动隐藏；
 * - 插件自定义页签：来自 `detailUi()` 的 `tabs` 容器；
 * - 「设置」：账号、插件信息、全部数据、网络代理与操作等通用卡片。
 *
 * 页签激活状态只在切换插件/账号时复位；轮询刷新节点树不会把用户踢回第一个页签。
 */
export function PluginDetailPage() {
  const { pluginId = '' } = useParams<{ pluginId: string }>()
  // 账号实例放在查询串里：刷新、通知跳转、从外部打开都能直达同一个账号
  const [searchParams, setSearchParams] = useSearchParams()
  const instanceParam = searchParams.get('instance') ?? ''

  const storePluginId = usePluginDetail((s) => s.pluginId)
  const storeInstanceId = usePluginDetail((s) => s.instanceId)
  const instances = usePluginDetail((s) => s.instances)
  const info = usePluginDetail((s) => s.info)
  const root = usePluginDetail((s) => s.root)
  const rootLoading = usePluginDetail((s) => s.rootLoading)
  const loading = usePluginDetail((s) => s.loading)
  const busy = usePluginDetail((s) => s.busy)
  const missing = usePluginDetail((s) => s.missing)
  const detailError = usePluginDetail((s) => s.error)
  const message = usePluginDetail((s) => s.message)

  // M7：详情页的「插件自定义」同样优先用插件自己的网页（按实例隔离）
  const pageKey = pluginWebKey(pluginId, storeInstanceId, 'view')
  const page = usePluginWeb((s) => s.pages[pageKey])
  const pageChecked = usePluginWeb((s) => s.checked[pageKey])
  const loadPage = usePluginWeb((s) => s.load)
  // 缓存失效（启停/覆盖安装等）后 checked 回到 false，随之重新拉取
  useEffect(() => {
    if (!pageChecked) void loadPage(pluginId, storeInstanceId)
  }, [pluginId, storeInstanceId, pageChecked, loadPage])

  const load = usePluginDetail((s) => s.load)
  const refresh = usePluginDetail((s) => s.refresh)
  const runAction = usePluginDetail((s) => s.runAction)
  const runSessionSubmit = usePluginDetail((s) => s.runSessionSubmit)
  const consumeMessage = usePluginDetail((s) => s.consumeMessage)
  const startLogin = usePlugins((s) => s.startLogin)
  const logout = usePlugins((s) => s.logout)
  const loginBusy = usePlugins((s) => s.loginBusy)
  const loginUi = usePlugins((s) => s.login)

  const [activeTab, setActiveTab] = useState<string>(PLUGIN_TAB)

  useEffect(() => {
    if (pluginId) void load(pluginId, instanceParam)
  }, [pluginId, instanceParam, load])

  // 切插件或切账号时回到默认页签；轮询刷新节点树不触发
  useEffect(() => {
    setActiveTab(PLUGIN_TAB)
  }, [pluginId, instanceParam])

  // 登录弹窗收起时静默重拉一次：登录成功后健康度、节点树与登录态都会变
  const loginWasOpen = useRef(false)
  useEffect(() => {
    if (loginWasOpen.current && !loginUi) void refresh(pluginId)
    loginWasOpen.current = !!loginUi
  }, [loginUi, pluginId, refresh])

  // 会话内容是宿主推过来的快照：页面有绑定节点时静默轮询，
  // 否则用户会停在「已连接但永远没有消息」的状态
  const hasBindings = useMemo(() => nodeHasBindings(root), [root])
  useEffect(() => {
    if (!pluginId || !hasBindings) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh(pluginId)
    }, 1500)
    return () => window.clearInterval(timer)
  }, [pluginId, hasBindings, refresh])

  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(consumeMessage, 4000)
    return () => window.clearTimeout(timer)
  }, [message, consumeMessage])

  /** 切账号只改查询串；详情数据由下面的 load effect 跟着重拉 */
  function switchInstance(next: string) {
    const params = new URLSearchParams()
    if (next) params.set('instance', next)
    setSearchParams(params)
  }

  /** 插件页签内容：插件声明后，剩余根卡片留在这里 */
  const content = useMemo(() => splitPluginTabs(root), [root])
  const tabs = useMemo<DetailTab[]>(() => {
    const items: DetailTab[] = []
    // 没有自定义页签时保留「插件」页（默认两页签）；有自定义页签且无剩余内容时隐藏
    if (content.rest || content.tabs.length === 0) {
      items.push({ key: PLUGIN_TAB, title: '插件' })
    }
    for (const tab of content.tabs) {
      items.push({ key: `${CUSTOM_TAB_PREFIX}${tab.key}`, title: tab.title })
    }
    items.push({ key: SETTINGS_TAB, title: '设置' })
    return items
  }, [content])
  const currentTab = tabs.some((tab) => tab.key === activeTab) ? activeTab : tabs[0].key
  const activeCustomTab = currentTab.startsWith(CUSTOM_TAB_PREFIX)
    ? content.tabs.find((tab) => `${CUSTOM_TAB_PREFIX}${tab.key}` === currentTab)
    : undefined

  // 宿主不支持实例时兜底成单个默认账号，界面不至于空掉
  const instanceOptions = instances.length
    ? instances
    : [{ instanceId: '', label: '默认账号' }]
  const rawLabels = instanceOptions.map((item) => item.label || '默认账号')
  const instanceLabels = disambiguateInstanceLabels(rawLabels)
  const currentIndex = instanceOptions.findIndex((item) => item.instanceId === storeInstanceId)
  const currentLabel = currentIndex >= 0 ? instanceLabels[currentIndex] : ''
  const currentRawLabel = currentIndex >= 0 ? rawLabels[currentIndex] : ''

  // store 还停在上一个插件/账号（切换后 effect 尚未跑）时也按加载中处理，避免串显
  if (loading || storePluginId !== pluginId || storeInstanceId !== instanceParam) {
    return <div className="lb-hint">正在读取插件详情…</div>
  }

  // 首次读取就失败（没有任何旧数据可显示）：给错误与重试，不误判为「已卸载」
  if (!missing && !info && detailError) {
    return (
      <div>
        <PageTitle>插件详情</PageTitle>
        <div className="lb-form-error">{detailError}</div>
        <button className="lb-btn" onClick={() => void load(pluginId, instanceParam)}>
          重试
        </button>{' '}
        <Link className="lb-btn" to="/plugins">
          返回插件列表
        </Link>
      </div>
    )
  }

  if (missing || !info) {
    return (
      <div>
        <PageTitle>插件详情</PageTitle>
        <div className="lb-hint">这个插件已不在插件列表里，可能已被卸载。</div>
        <Link className="lb-btn" to="/plugins">
          返回插件列表
        </Link>
      </div>
    )
  }

  const loggedIn = info.needsLogin && info.loginText.startsWith('已登录')
  const loginStatus = info.loginText || (info.authStateUnknown ? '登录状态待确认' : '未登录')

  return (
    <div>
      <div className="lb-detail-head">
        <Link className="lb-btn lb-btn-ghost" to="/plugins">
          ← 返回
        </Link>
        <div className="lb-detail-ident">
          {info.logo && (
            <span className="lb-detail-logo">
              <img src={info.logo} alt="" />
            </span>
          )}
          <PageTitle>{info.displayName}</PageTitle>
          <span className="lb-pill">v{info.versionName}</span>
          {info.needsLogin && (
            <>
              <span className={`lb-pill${loggedIn ? '' : ' lb-pill-warn'}`}>{loginStatus}</span>
              <button
                className="lb-btn lb-btn-ghost"
                disabled={loginBusy}
                onClick={() => {
                  if (loggedIn) {
                    void logout(info, storeInstanceId).then(() => refresh(pluginId))
                  } else {
                    void startLogin(info, storeInstanceId)
                  }
                }}
              >
                {loggedIn ? '退出登录' : '登录'}
              </button>
            </>
          )}
        </div>
      </div>

      <div className="lb-tabs" role="tablist" aria-label="插件页面">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={tab.key === currentTab}
            className={`lb-tab${tab.key === currentTab ? ' lb-tab-active' : ''}`}
            onClick={() => setActiveTab(tab.key)}
          >
            {tab.title}
          </button>
        ))}
      </div>

      {message && (
        <div className="lb-toast" role="status">
          <span>{message}</span>
          <button className="lb-btn lb-btn-ghost" onClick={consumeMessage}>
            知道了
          </button>
        </div>
      )}

      <div role="tabpanel">
        {currentTab === PLUGIN_TAB && (
          <PluginPageContent
            pluginId={pluginId}
            instanceId={storeInstanceId}
            info={info}
            root={content.rest}
            rootLoading={rootLoading}
            page={page}
            busy={busy}
            onAction={(actionId, value) => void runAction(pluginId, actionId, value)}
            onSessionSubmit={(key, text) => void runSessionSubmit(pluginId, key, text)}
            onRefresh={() => void refresh(pluginId)}
          />
        )}

        {activeCustomTab && (
          <PluginSections
            pluginId={pluginId}
            instanceId={storeInstanceId}
            root={{ type: 'column', card: false, children: activeCustomTab.nodes }}
            busy={busy}
            onAction={(actionId, value) => void runAction(pluginId, actionId, value)}
            onSessionSubmit={(key, text) => void runSessionSubmit(pluginId, key, text)}
          />
        )}

        {currentTab === SETTINGS_TAB && (
          <PluginDetailSettings
            pluginId={pluginId}
            instanceId={storeInstanceId}
            info={info}
            instanceOptions={instanceOptions}
            instanceLabels={instanceLabels}
            currentLabel={currentLabel}
            currentRawLabel={currentRawLabel}
            onSwitchInstance={switchInstance}
          />
        )}
      </div>

      <PluginLoginDialog />
    </div>
  )
}

/** 「插件」页签：网页入口优先，其次节点树；未启用或没有内容时给对应说明 */
function PluginPageContent({
  pluginId,
  instanceId,
  info,
  root,
  rootLoading,
  page,
  busy,
  onAction,
  onSessionSubmit,
  onRefresh,
}: {
  pluginId: string
  instanceId: string
  info: { trusted: boolean; displayName: string; logo?: string | null }
  root: PluginNodeDto | null
  rootLoading: boolean
  page: PluginWebPageDto | null | undefined
  busy: boolean
  onAction: (actionId: string, value?: string) => void
  onSessionSubmit: (key: string, text: string) => void
  onRefresh: () => void
}) {
  if (!info.trusted) {
    return (
      <div className="lb-block">
        <div className="lb-hint">插件已停止使用，重新启用后才会加载它的内容。</div>
      </div>
    )
  }

  const hasPage = page?.available === true
  // 包内网页本身就是详情页的全部内容，整页交给它自己画
  if (hasPage && !page?.external) {
    return (
      <div className="lb-block">
        <PluginFrame pluginId={pluginId} instanceId={instanceId} title={page?.entry ?? undefined} />
      </div>
    )
  }

  // 外部站点是另一套完整应用，详情页这一块放不下；但插件在 `detailUi` 里声明的
  // 卡片不能因此消失——入口由插件自己在卡片里给（`button launch: 'surface'`）。
  if (root) {
    return (
      <PluginSections
        pluginId={pluginId}
        instanceId={instanceId}
        root={root}
        busy={busy}
        onAction={onAction}
        onSessionSubmit={onSessionSubmit}
      />
    )
  }

  if (hasPage) {
    // 外部网页是另一套完整应用，详情页这一块放不下，只给入口
    return (
      <div className="lb-block">
        <div className="lb-hint">
          这个插件使用外部网页入口（{page?.external}），需要在沉浸式页面里打开。
          <button
            type="button"
            className="lb-btn"
            onClick={() => {
              void (async () => {
                try {
                  await bridge.call('surface.enter', { pluginId, instanceId })
                } catch {
                  return
                }
                await surfaceContainer.open({
                  pluginId,
                  instanceId,
                  label: info.displayName,
                  icon: info.logo ?? undefined,
                })
              })()
            }}
          >
            在沉浸页打开
          </button>
        </div>
      </div>
    )
  }

  if (rootLoading) {
    return (
      <div className="lb-block">
        <div className="lb-hint">
          正在加载插件内容…
          <button type="button" className="lb-btn lb-btn-ghost" onClick={onRefresh}>
            重试
          </button>
        </div>
      </div>
    )
  }

  return <div className="lb-hint">插件还没有声明任何展示内容。</div>
}
