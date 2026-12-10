import { useEffect, type ReactNode } from 'react'
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom'
import type { PanelTabDto } from '../bridge/types'
import { Card, PageTitle } from '../components/Card'
import { PanelGrid } from '../components/panel/PanelGridView'
import { enabledTabs, tabPath, usePanels } from '../store/panels'

/**
 * 面板容器（M4 + M5b）。
 *
 * `#/panel/:tabId` 决定画哪个页签：
 * - 面板页签与用户自建页签 → 卡片网格（可编辑、拖动、缩放、增删）
 * - 规则 / 趋势 / 指标 / 提醒 / 通知源 / 自检 → 该页还没 Web 化，画占位说明
 * - 插件 / 设置 → 重定向到各自的独立路由
 *
 * 读数与布局分两次取：布局走 `panel.list`（壳与页面共用），读数走 `panel.overview`
 * （按当前页签）。所有写操作落库后由 store 重新拉这两份数据，组件不维护本地副本。
 */
export function PanelPage() {
  const { tabId } = useParams<{ tabId: string }>()
  const data = usePanels((s) => s.data)
  const ready = usePanels((s) => s.ready)
  const error = usePanels((s) => s.error)
  const load = usePanels((s) => s.load)
  const overview = usePanels((s) => s.overview)
  const overviewTabId = usePanels((s) => s.overviewTabId)
  const overviewError = usePanels((s) => s.overviewError)
  const loadOverview = usePanels((s) => s.loadOverview)
  const restoreTabs = usePanels((s) => s.restoreTabs)
  const navigate = useNavigate()

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (tabId) void loadOverview(tabId)
  }, [tabId, loadOverview])

  if (error) return <ErrorText message={error} />
  if (!ready || !data) return <Muted>正在读取面板…</Muted>

  const tabs = enabledTabs(data)
  if (tabs.length === 0) {
    return (
      <EmptyTabs
        onRestore={() => {
          void restoreTabs().then((ok) => {
            if (ok) navigate('/panel')
          })
        }}
      />
    )
  }

  // `#/panel` 没带页签：落到第一个可见页签，地址栏同步成具体页签
  if (!tabId) return <Navigate to={tabPath(tabs[0])} replace />

  // 页签还在、只是被隐藏了：切回第一个可见页签，而不是报「不存在」
  const stored = data.tabs.find((item) => item.tabId === tabId)
  if (stored && !stored.enabled) return <Navigate to={tabPath(tabs[0])} replace />

  const tab = tabs.find((item) => item.tabId === tabId)
  if (!tab) return <UnknownTab tabId={tabId} first={tabs[0]} />

  if (tab.route === 'plugin') return <Navigate to="/plugins" replace />
  if (tab.route === 'settings') return <Navigate to="/settings" replace />
  if (tab.route === 'rules') return <Navigate to="/rules" replace />
  if (tab.route === 'trend') return <Navigate to="/trend" replace />
  if (tab.route === 'metrics') return <Navigate to="/metrics" replace />
  if (tab.route === 'remind') return <Navigate to="/remind" replace />
  if (tab.route === 'notice') return <Navigate to="/notice" replace />
  if (tab.route === 'debug') return <Navigate to="/debug" replace />
  // 任务编排是独立页面（列表 + 编辑），页签只作为入口
  if (tab.route === 'tasks') return <Navigate to="/tasks" replace />

  const cards = (data.cardsByTab[tab.tabId] ?? []).slice().sort((a, b) => a.order - b.order)
  const pendingPage = tab.route != null && tab.route !== 'panel'
  const current = overviewTabId === tab.tabId ? overview : null
  // 跨页签移动只列卡片页签：内置整页放不下卡，用户自建页 route 为 null
  const targets = data.tabs.filter(
    (item) =>
      item.tabId !== tab.tabId &&
      ((item.isBuiltin && item.route === 'panel') || (!item.isBuiltin && item.route === null)),
  )

  return (
    <div>
      <PageTitle>{tab.name}</PageTitle>
      <Muted>{tab.isBuiltin ? `内置页签 · ${tab.route ?? '—'}` : '自建页签'}</Muted>

      {pendingPage ? (
        <PendingPageNotice tabName={tab.name} route={tab.route ?? ''} />
      ) : (
        <>
          {current && !current.available && (
            <div className="lb-form-error lb-mt-2">
              面板数据未装配（当前环境无面板后端），卡片只显示布局。
            </div>
          )}
          {overviewError && overviewTabId === tab.tabId && (
            <div className="lb-form-error lb-mt-2">
              读数加载失败：{overviewError}
            </div>
          )}
          <PanelGrid key={tab.tabId} tab={tab} cards={cards} targets={targets} />
        </>
      )}
    </div>
  )
}

/** 该页签的 Web 实现还没接上（用户自建页签之外的未知内置路由） */
function PendingPageNotice({ tabName, route }: { tabName: string; route: string }) {
  return (
    <div className="lb-mt-4">
      <Card>
        <div className="lb-section-heading">「{tabName}」页尚未接入 Web 版</div>
        <Muted>
          页签数据与布局已保留（路由 <code>{route}</code>），页面内容随 M5 页面迁移补齐。
        </Muted>
      </Card>
    </div>
  )
}

/** 地址里的页签不存在（被删或降级前的旧链接） */
function UnknownTab({ tabId, first }: { tabId: string; first: PanelTabDto }) {
  return (
    <Card>
      <div className="lb-section-heading">页签不存在</div>
      <Muted>找不到页签「{tabId}」，它可能已被删除。</Muted>
      <div className="lb-mt-3 lb-text-md">
        <Link to={tabPath(first)} className="lb-link">
          回到第一个页签
        </Link>
      </div>
    </Card>
  )
}

function EmptyTabs({ onRestore }: { onRestore: () => void }) {
  return (
    <Card>
      <div className="lb-section-heading">没有可显示的页签</div>
      <Muted>
        页签可能被删空，或全部被隐藏了。恢复默认只会重新打开内置页签，
        不会删除你的卡片与自建页签。
      </Muted>
      <div className="lb-mt-3">
        <button className="lb-btn lb-btn-primary" onClick={onRestore}>
          恢复默认页签
        </button>
      </div>
    </Card>
  )
}

function Muted({ children }: { children: ReactNode }) {
  return <div className="lb-muted-md">{children}</div>
}

function ErrorText({ message }: { message: string }) {
  return <div className="lb-error-md">加载失败：{message}</div>
}
