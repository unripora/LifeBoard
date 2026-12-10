import { useEffect } from 'react'
import { createHashRouter, Navigate, RouterProvider } from 'react-router-dom'
import { MetricsPage } from './pages/MetricsPage'
import { NoticePage } from './pages/NoticePage'
import { PanelPage } from './pages/PanelPage'
import { PluginDetailPage } from './pages/PluginDetailPage'
import { PluginsPage } from './pages/PluginsPage'
import { DebugPage } from './pages/DebugPage'
import { RemindPage } from './pages/RemindPage'
import { RuleEditPage } from './pages/RuleEditPage'
import { RulesPage } from './pages/RulesPage'
import { SettingsPage } from './pages/SettingsPage'
import { TaskEditPage } from './pages/TaskEditPage'
import { TrendPage } from './pages/TrendPage'
import { WorkflowEditPage } from './pages/WorkflowEditPage'
import { WorkflowsPage } from './pages/WorkflowsPage'
import { Shell } from './shell/Shell'
import { useCapabilities } from './bridge/capabilities'
import { applyAppearance, useAppearance } from './store/appearance'
import { initAutoSync } from './store/autoSync'
import { usePanels } from './store/panels'

/**
 * 路由用 hash 模式：WebView 里没有服务端 rewrite，`#/panel` 这类地址
 * 在任何 origin 下都能直接打开，不需要额外的 404 兜底配置。
 */
const router = createHashRouter([
  {
    path: '/',
    element: <Shell />,
    children: [
      { index: true, element: <Navigate to="/panel" replace /> },
      { path: 'panel', element: <PanelPage /> },
      { path: 'panel/:tabId', element: <PanelPage /> },
      { path: 'task/new', element: <TaskEditPage /> },
      { path: 'task/:id', element: <TaskEditPage /> },
      { path: 'tasks', element: <WorkflowsPage /> },
      { path: 'tasks/new', element: <WorkflowEditPage /> },
      { path: 'tasks/:id', element: <WorkflowEditPage /> },
      { path: 'rules', element: <RulesPage /> },
      { path: 'rules/:ruleId', element: <RuleEditPage /> },
      { path: 'trend', element: <TrendPage /> },
      { path: 'metrics', element: <MetricsPage /> },
      { path: 'remind', element: <RemindPage /> },
      { path: 'notice', element: <NoticePage /> },
      { path: 'debug', element: <DebugPage /> },
      { path: 'plugins', element: <PluginsPage /> },
      { path: 'plugins/:pluginId', element: <PluginDetailPage /> },
      { path: 'settings', element: <SettingsPage /> },
      { path: '*', element: <Navigate to="/panel" replace /> },
    ],
  },
])

export function App() {
  const load = useAppearance((s) => s.load)
  const mode = useAppearance((s) => s.mode)
  const loadCapabilities = useCapabilities((s) => s.load)

  // 启动时读一次外观偏好（键名与 Kotlin 侧一致）
  useEffect(() => {
    void load()
  }, [load])

  // 能力快照（D10）：首屏就拿到，避免按平台名猜功能
  useEffect(() => {
    void loadCapabilities()
  }, [loadCapabilities])

  // 多设备同步：改动后防抖上传 + 启动/回前台按间隔检查
  useEffect(() => {
    initAutoSync()
    const refreshPanels = () => {
      void useAppearance.getState().load()
      const panels = usePanels.getState()
      void panels.refresh().then(() => {
        const tabId = usePanels.getState().overviewTabId
        if (tabId) void panels.refreshOverview(tabId)
      })
    }
    window.addEventListener('lb:sync-applied', refreshPanels)
    return () => window.removeEventListener('lb:sync-applied', refreshPanels)
  }, [])

  // 从系统设置授权回来时窗口重新聚焦，重读快照（D10：Android 授权后要刷新）
  useEffect(() => {
    function onFocus() {
      void loadCapabilities()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [loadCapabilities])

  // 「跟随系统」时，系统主题变化要实时换色（WebView 里同样有效）
  useEffect(() => {
    if (mode !== 'SYSTEM') return
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => {
      applyAppearance('SYSTEM')
    }
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [mode])

  // 自定义样式写坏界面时的逃生通道：清空后立即恢复默认外观。
  // 用快捷键而不是设置页按钮，避免样式把入口一起藏掉后无从操作。
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!event.ctrlKey || !event.altKey || !event.shiftKey) return
      if (event.key.toLowerCase() !== 'r') return
      event.preventDefault()
      useAppearance.getState().setCustomCss('')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return <RouterProvider router={router} />
}
