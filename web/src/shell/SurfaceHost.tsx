import { useEffect } from 'react'
import { Icon } from '../components/Icon'
import { PluginFrame } from '../plugin-iframe/PluginFrame'
import { usePluginWeb } from '../store/pluginWeb'
import { useSurface } from '../store/surface'

/**
 * 沉浸式 Surface 覆盖层（P0）。
 *
 * 前台时铺满视口渲染插件网页；折叠时卸载 iframe 并让 store 触发 trim + 采样。
 * 状态与内存时序都在 `store/surface.ts`，这里只负责渲染与快捷键：
 *
 * - 首次进入先弹授权确认，按插件记忆到宿主设置，详情页可撤销；
 * - 单实例：由 store 的 phase 保证，同一时刻只有一个 pluginId；
 * - Esc 退出：前台时折叠页面（回到壳）；确认面板上等同于取消；
 * - 事件解绑：所有监听都随组件卸载返回清理函数。
 *
 * Android 通知入口、可拖动浮标、后台媒体播放分别属于 P0-A / P1 / P2，本层不做。
 */
export function SurfaceHost() {
  const phase = useSurface((s) => s.phase)
  const pluginId = useSurface((s) => s.pluginId)
  const needsAuth = useSurface((s) => s.needsAuth)
  const metrics = useSurface((s) => s.metrics)
  const collapse = useSurface((s) => s.collapse)
  const grant = useSurface((s) => s.grant)
  const deny = useSurface((s) => s.deny)

  const page = usePluginWeb((s) => (pluginId ? s.pages[pluginId] : undefined))
  const pageChecked = usePluginWeb((s) => (pluginId ? s.checked[pluginId] : false))
  const loadPage = usePluginWeb((s) => s.load)

  // 进入前台且已授权才加载插件网页；确认面板与折叠/关闭时不拉取
  useEffect(() => {
    if (phase === 'foreground' && !needsAuth && pluginId && !pageChecked) void loadPage(pluginId)
  }, [phase, needsAuth, pluginId, pageChecked, loadPage])

  // Esc：确认面板上等同取消，前台时折叠；折叠态的监听随 phase 解绑
  useEffect(() => {
    if (phase !== 'foreground') return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.repeat) return
      event.preventDefault()
      if (needsAuth) void deny()
      else void collapse()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [phase, needsAuth, collapse, deny])

  if (phase === 'closed' || !pluginId) return null

  const html = page?.available ? page.html : null

  return (
    <div className="lb-surface" data-phase={phase} role="dialog" aria-modal="true" aria-label="沉浸式页面">
      <div className="lb-surface-topbar">
        <span className="lb-surface-title">
          {needsAuth ? '沉浸式页面' : (page?.entry ?? `插件 ${pluginId}`)}
        </span>
        {!needsAuth && (
          <span className="lb-surface-memory" title="进入前 → 折叠后（MB），差值为回收量">
            {metrics.baselineMb != null
              ? `${metrics.baselineMb} → ${metrics.afterCollapseMb ?? '…'} MB${
                  metrics.savedMb != null ? `（回收 ${metrics.savedMb}）` : ''
                }`
              : '内存采样中…'}
          </span>
        )}
        {!needsAuth && (
          <button
            type="button"
            className="lb-surface-btn"
            onClick={() => void collapse()}
            title="折叠页面并清理内存（Esc）"
            aria-label="折叠页面"
          >
            <Icon name="win-minimize" size={16} />
          </button>
        )}
      </div>

      {phase === 'foreground' && !needsAuth && (
        <div className="lb-surface-stage">
          {html ? (
            <PluginFrame pluginId={pluginId} html={html} title={page?.entry ?? undefined} fill />
          ) : (
            <div className="lb-surface-placeholder">
              {pageChecked
                ? (page?.message ?? '插件没有可用的网页入口')
                : '正在载入插件页面…'}
            </div>
          )}
        </div>
      )}

      {phase === 'foreground' && needsAuth && (
        <div className="lb-surface-auth">
          <div className="lb-surface-auth-card">
            <strong className="lb-surface-auth-title">进入沉浸式页面？</strong>
            <p className="lb-surface-auth-text">
              插件「{pluginId}」将在宿主内打开一个全屏页面。全屏页面会占用较多内存，
              折叠或退出时会自动卸载并清理。允许后可在插件详情页撤销。
            </p>
            <div className="lb-surface-auth-actions">
              <button type="button" className="lb-btn" onClick={() => void deny()}>
                取消
              </button>
              <button type="button" className="lb-btn lb-btn-primary" onClick={() => void grant()}>
                允许进入
              </button>
            </div>
          </div>
        </div>
      )}

      {phase === 'collapsed' && (
        <div className="lb-surface-collapsed">
          <span>页面已折叠，内存已清理</span>
          <button
            type="button"
            className="lb-btn lb-btn-primary"
            onClick={() => void useSurface.getState().resume()}
          >
            恢复页面
          </button>
          <button
            type="button"
            className="lb-btn"
            onClick={() => void useSurface.getState().close()}
          >
            关闭
          </button>
        </div>
      )}
    </div>
  )
}
