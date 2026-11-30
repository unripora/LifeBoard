import { useEffect } from 'react'
import { createHashRouter, Navigate, RouterProvider } from 'react-router-dom'
import { MetricsPage } from './pages/MetricsPage'
import { PanelPage } from './pages/PanelPage'
import { PluginDetailPage } from './pages/PluginDetailPage'
import { PluginsPage } from './pages/PluginsPage'
import { RemindPage } from './pages/RemindPage'
import { RuleEditPage } from './pages/RuleEditPage'
import { RulesPage } from './pages/RulesPage'
import { SettingsPage } from './pages/SettingsPage'
import { TaskEditPage } from './pages/TaskEditPage'
import { TrendPage } from './pages/TrendPage'
import { Shell } from './shell/Shell'
import { applyAppearance, useAppearance } from './store/appearance'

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
      { path: 'rules', element: <RulesPage /> },
      { path: 'rules/:ruleId', element: <RuleEditPage /> },
      { path: 'trend', element: <TrendPage /> },
      { path: 'metrics', element: <MetricsPage /> },
      { path: 'remind', element: <RemindPage /> },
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

  // 启动时读一次外观偏好（键名与 Kotlin 侧一致）
  useEffect(() => {
    void load()
  }, [load])

  // 「跟随系统」时，系统主题变化要实时换色（WebView 里同样有效）
  useEffect(() => {
    if (mode !== 'SYSTEM') return
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => {
      const palette = useAppearance.getState().palette
      applyAppearance('SYSTEM', palette)
    }
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [mode])

  return <RouterProvider router={router} />
}
