import { useEffect, useState } from 'react'
import { PluginFrame } from '../plugin-iframe/PluginFrame'
import { pluginWebKey, usePluginWeb } from '../store/pluginWeb'
import { useSurface } from '../store/surface'
import { SurfaceBadge } from './SurfaceBadge'
import { surfaceChromeOf } from './surfaceChrome'

/**
 * 沉浸式 Surface 覆盖层（P0）与折叠态浮标（P1）。
 *
 * 前台时铺满视口渲染插件网页；折叠时卸载 iframe，覆盖层整体撤离（壳恢复可用），
 * 只剩右侧一个可拖动浮标。状态与内存时序都在 `store/surface.ts`，这里只负责渲染与快捷键：
 *
 * - 首次进入先弹授权确认，按插件记忆到宿主设置，详情页可撤销；
 * - 单实例：由 store 的 phase 保证，同一时刻只有一个 pluginId；
 * - 地址：每次进入/恢复都通过 `purpose:'surface'` 重新向宿主解析，前端不缓存；
 * - Esc 退出：前台时折叠页面（回到壳）；确认面板上等同于取消；
 * - 事件解绑：所有监听都随组件卸载返回清理函数。
 */
export function SurfaceHost() {
  const phase = useSurface((s) => s.phase)
  const pluginId = useSurface((s) => s.pluginId)
  const pluginLabel = useSurface((s) => s.pluginLabel)
  const instanceId = useSurface((s) => s.instanceId)
  const needsAuth = useSurface((s) => s.needsAuth)
  const collapse = useSurface((s) => s.collapse)
  const stop = useSurface((s) => s.stop)
  const grant = useSurface((s) => s.grant)
  const deny = useSurface((s) => s.deny)
  const skinPrompt = useSurface((s) => s.skinPrompt)
  const allowSkin = useSurface((s) => s.allowSkin)
  const denySkin = useSurface((s) => s.denySkin)

  const pageKey = pluginId ? pluginWebKey(pluginId, instanceId, 'surface') : ''
  const page = usePluginWeb((s) => (pageKey ? s.pages[pageKey] : undefined))
  const error = usePluginWeb((s) => (pageKey ? s.errors[pageKey] : null))
  const resolveSurface = usePluginWeb((s) => s.resolveSurface)
  const skinGate = useSurface((s) => s.skinGate)
  const skinReason = useSurface((s) => s.skinReason)
  const prepareSkin = useSurface((s) => s.prepareSkin)
  const [resolving, setResolving] = useState(false)

  // 每次进入前台（含折叠后恢复）都重新解析，并走一次原生皮肤门（M3）。
  // 即使插件没有皮肤，也要 set 一次确认旧注册已清理（safeToNavigate）。
  useEffect(() => {
    if (phase !== 'foreground' || needsAuth || !pluginId) return
    let cancelled = false
    setResolving(true)
    void resolveSurface(pluginId, instanceId)
      .then((resolved) => {
        if (cancelled) return
        return prepareSkin(resolved)
      })
      .finally(() => {
        if (!cancelled) setResolving(false)
      })
    return () => {
      cancelled = true
    }
  }, [phase, needsAuth, pluginId, instanceId, resolveSurface, prepareSkin])

  // Esc：确认面板上等同取消，前台时折叠；折叠态的监听随 phase 解绑
  useEffect(() => {
    if (phase !== 'foreground') return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.repeat) return
      event.preventDefault()
      if (skinPrompt) void denySkin()
      else if (needsAuth) void deny()
      else void collapse()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [phase, needsAuth, skinPrompt, collapse, deny, denySkin])

  if (phase === 'closed' || !pluginId) return null

  // 折叠态不盖壳：只留浮标，壳的顶栏、侧栏、面板都可正常使用
  if (phase === 'collapsed') return <SurfaceBadge />

  // 只认本次 surface 解析的结果：旧实例/旧用途的页面不能闪一下再换。
  const current =
    page && page.purpose === 'surface' && (page.instanceId ?? '') === instanceId ? page : null
  const loading = resolving || !current
  const { styleVars, actionGroups } = surfaceChromeOf(current?.surface)

  return (
    <div
      className="lb-surface"
      data-phase={phase}
      role="dialog"
      aria-modal="true"
      aria-label="沉浸式页面"
      style={styleVars}
    >
      {phase === 'foreground' && !needsAuth && (
        <div className="lb-surface-stage">
          {current?.available && (skinGate === 'active' || skinGate === 'inactive') ? (
            <PluginFrame
              pluginId={pluginId}
              instanceId={instanceId}
              external={current.external ?? undefined}
              title={current.external ? undefined : (current.entry ?? undefined)}
              fill
            />
          ) : (
            <div className="lb-surface-placeholder">
              {skinGate === 'blocked'
                ? (skinReason ?? '皮肤初始化失败，已停止打开该页面')
                : skinGate === 'cleanup-pending'
                  ? '正在清理上一次会话…'
                  : skinPrompt
                    ? '等待确认皮肤权限…'
                    : loading
                      ? '正在解析插件页面…'
                      : (current?.message ?? error ?? '插件没有可用的网页入口')}
            </div>
          )}
          {/* 退出入口必须常驻：iframe 通常是别的 origin，焦点在页面里时
              键盘事件不会冒泡到宿主，Esc 只在宿主页面持有焦点时有效。
              按钮放在 iframe 之上，触屏与跨域页面都点得到。 */}
          {actionGroups.map((group) => (
            <div
              key={group.placement}
              className={`lb-surface-actions lb-surface-actions--${group.placement}`}
            >
              {group.kinds.map((kind) =>
                kind === 'collapse' ? (
                  <button
                    key="collapse"
                    type="button"
                    className="lb-surface-action"
                    onClick={() => void collapse()}
                    title="折叠到右侧浮标"
                  >
                    折叠
                  </button>
                ) : (
                  <button
                    key="close"
                    type="button"
                    className="lb-surface-action lb-surface-action-danger"
                    onClick={() => void stop()}
                    title="停止并关闭"
                  >
                    关闭
                  </button>
                ),
              )}
            </div>
          ))}
          {/* 只出现一次：默认界面没有任何宿主元素，需要告诉用户怎么退出去 */}
          <div className="lb-surface-hint" aria-hidden="true">
            Esc 折叠 · 右上角可退出
          </div>
        </div>
      )}

      {phase === 'foreground' && !needsAuth && skinPrompt && (
        <div className="lb-surface-auth">
          <div className="lb-surface-auth-card">
            <strong className="lb-surface-auth-title">允许插件在这个站点运行皮肤？</strong>
            <p className="lb-surface-auth-text">
              插件「{pluginLabel ?? pluginId}」会在 {skinPrompt.origin ?? '该站点'} 的页面中
              运行自己的脚本与样式，因此可以读取这个页面的内容。
              权限覆盖当前 WebView 中该站点的文档与同源子 frame，其他地址不会注入；
              允许后可在插件详情页撤销。
            </p>
            <div className="lb-surface-auth-actions">
              <button type="button" className="lb-btn" onClick={() => void denySkin()}>
                仅本次不运行
              </button>
              <button
                type="button"
                className="lb-btn lb-btn-primary"
                onClick={() => void allowSkin()}
              >
                允许运行
              </button>
            </div>
          </div>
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
    </div>
  )
}
