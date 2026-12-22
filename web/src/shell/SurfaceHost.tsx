import { useEffect, useRef, useState } from 'react'
import { bridge } from '../bridge'
import { PLUGIN_ORIGIN } from '../plugin-iframe/PluginFrame'
import { pluginWebKey, usePluginWeb } from '../store/pluginWeb'
import { usePluginDetail } from '../store/pluginDetail'
import { useSurface } from '../store/surface'
import { hasDesktopShell } from '../surface/desktopSite'
import {
  closeNativeSite,
  foldNativeSite,
  onNativeSiteCloseRequested,
  onNativeSiteClosed,
  onNativeSiteLoaded,
  onNativeSiteMinimized,
  onNativeSiteOpenFailed,
  openNativeSite as openSiteWindow,
} from '../surface/nativeSite'
import { hasAndroidShell } from '../surface/platform'
import { ownsContainerEvent, type ContainerEvent, type NativeAttempt } from '../surface/session'
import { SurfaceBadge } from './SurfaceBadge'
import { surfaceChromeOf } from './surfaceChrome'

/** 宿主在沉浸页生命周期事件上回调插件状态同步时使用的保留动作名 */
const SURFACE_SYNC_ACTION = 'surface-lifecycle'
type SurfaceSyncPhase = 'loaded' | 'minimized' | 'closing'

/**
 * 让插件跟随用户对沉浸页的操作同步数据（进入/刷新完成、最小化、退出前）。
 * 插件未处理该动作时返回 noop，失败静默；随后刷新当前插件详情里的缓存快照。
 */
async function syncSurfacePlugin(pluginId: string, phase: SurfaceSyncPhase): Promise<void> {
  try {
    await bridge.call('plugin.action', { pluginId, actionId: SURFACE_SYNC_ACTION, value: phase })
  } catch {
    // 老插件/未处理该动作：不影响页面浏览与关闭
  }
  const detail = usePluginDetail.getState()
  if (detail.pluginId === pluginId) void detail.refresh(pluginId).catch(() => undefined)
}

/** 事件是否属于当前前台会话（编号优先，其次宿主令牌，最后插件身份兼容旧宿主） */
function matchesForeground(state: ReturnType<typeof useSurface.getState>, event: ContainerEvent): boolean {
  if (event.surfaceId && state.surfaceId) {
    if (event.surfaceId === state.surfaceId) return true
  }
  if (event.sessionId && state.sessionId) {
    if (event.sessionId === state.sessionId) return true
  } else if (!event.surfaceId && state.pluginId && event.pluginId === state.pluginId) {
    if (event.instanceId === undefined) return true
    if (event.instanceId === state.instanceId) return true
  }
  return state.pluginId === event.pluginId && !event.sessionId && !event.surfaceId
}

/** 事件是否指向某条折叠会话 */
function matchesCollapsed(event: ContainerEvent): boolean {
  return useSurface
    .getState()
    .collapsed.some(
      (item) =>
        (event.sessionId && item.sessionId === event.sessionId) ||
        (event.surfaceId && item.surfaceId === event.surfaceId),
    )
}

/**
 * 沉浸式 Surface 覆盖层（P0）与多会话事件协调。
 *
 * 前台时铺满视口承载一个会话；折叠的会话进入 store 的 `collapsed` 列表，由
 * `SurfaceBadge` 渲染多枚浮标。状态机、授权与折叠时序都在 `store/surface.ts`，
 * 这里只负责渲染当前前台、把宿主事件分派到对应会话与快捷键：
 *
 * - 首次进入先弹授权确认，按插件记忆到宿主设置，详情页可撤销；
 * - 地址：每次进入/恢复都通过 `purpose:'surface'` 重新向宿主解析，不缓存；
 * - Esc 退出：前台时折叠页面（回到壳）；确认面板上等同于取消；
 * - 事件解绑：所有监听都随组件卸载返回清理函数。
 */
export function SurfaceHost() {
  const phase = useSurface((s) => s.phase)
  const sessionId = useSurface((s) => s.sessionId)
  const surfaceId = useSurface((s) => s.surfaceId)
  const pluginId = useSurface((s) => s.pluginId)
  const pluginLabel = useSurface((s) => s.pluginLabel)
  const instanceId = useSurface((s) => s.instanceId)
  // 本次进入的站内位置；只在解析地址时用，切换位置由 `enter` 触发重解析
  const route = useSurface((s) => s.route)
  const needsAuth = useSurface((s) => s.needsAuth)
  const collapse = useSurface((s) => s.collapse)
  const stop = useSurface((s) => s.stop)
  const grant = useSurface((s) => s.grant)
  const deny = useSurface((s) => s.deny)
  const skinPrompt = useSurface((s) => s.skinPrompt)
  const allowSkin = useSurface((s) => s.allowSkin)
  const denySkin = useSurface((s) => s.denySkin)
  const collapsedCount = useSurface((s) => s.collapsed.length)

  const pageKey = pluginId ? pluginWebKey(pluginId, instanceId, 'surface') : ''
  const page = usePluginWeb((s) => (pageKey ? s.pages[pageKey] : undefined))
  const error = usePluginWeb((s) => (pageKey ? s.errors[pageKey] : null))
  const resolveSurface = usePluginWeb((s) => s.resolveSurface)
  const skinGate = useSurface((s) => s.skinGate)
  const skinReason = useSurface((s) => s.skinReason)
  const prepareSkin = useSurface((s) => s.prepareSkin)
  const [resolving, setResolving] = useState(false)

  // 只认本次 surface 解析的结果：旧实例/旧用途的页面不能闪一下再换。
  const current =
    page && page.purpose === 'surface' && (page.instanceId ?? '') === instanceId ? page : null

  /**
   * 独立容器可用性：Android 壳 / 桌面壳。浏览器调试没有容器，只显示提示。
   */
  const shellAvailable = hasAndroidShell() || hasDesktopShell()

  /**
   * 外部站点与包内页都走独立容器（阶段 8 起不再有 iframe 承载）。
   *
   * 条件与渲染门槛一致：已授权、皮肤门已放行、没有待确认的皮肤弹层。
   */
  const nativeSiteUrl =
    shellAvailable &&
    phase === 'foreground' &&
    !needsAuth &&
    !skinPrompt &&
    (skinGate === 'active' || skinGate === 'inactive') &&
    current?.available
      ? (current.external ??
        (current.entry ? `${PLUGIN_ORIGIN}/${pluginId}/${current.entry}` : null))
      : null
  const nativeOpenedRef = useRef('')
  /** 当前是否真的有原生容器在跑；用于折叠/关闭时通知宿主收窗 */
  const attempt = useRef<NativeAttempt | null>(null)
  /** 窗口已最小化（桌面窗口只是隐藏、仍存在）；真正关闭时要销毁它 */
  const nativeHiddenRef = useRef(false)
  const [nativeError, setNativeError] = useState<string | null>(null)
  /**
   * 原生容器会话标志（渲染用）。
   *
   * 从开窗成功起、到收到 closed/minimized 为止，宿主一律不挂覆盖层。
   * 只按 `nativeSiteUrl` 判断不够：解析被重新触发时它会短暂变成 null，
   * 那一瞬间插进来的占位层就是关窗后「多出来一页」的来源。
   */
  const [openedSession, setOpenedSession] = useState('')
  const nativeSession = openedSession === sessionId && !!sessionId

  function openNative(url: string) {
    const request: NativeAttempt = { sessionId, surfaceId, kind: 'pending' }
    attempt.current = request
    setNativeError(null)
    function isCurrent() {
      const state = useSurface.getState()
      return attempt.current === request && state.sessionId === sessionId && state.phase === 'foreground'
    }
    void openSiteWindow({
      sessionId,
      pluginId: pluginId ?? '',
      instanceId,
      url,
      resolutionId: current?.resolutionId ?? undefined,
      surfaceId,
    })
      .then((result) => {
        if (!isCurrent()) return
        request.kind = result.embedded ? 'embedded' : result.sessionId ? 'standalone' : 'legacy'
        request.surfaceId = result.surfaceId ?? request.surfaceId ?? null
        // 宿主分配/确认的令牌绑定到当前会话，后续 minimize/close 定向到它
        if (result.surfaceId) useSurface.getState().bindSurfaceId(result.surfaceId)
        nativeHiddenRef.current = false
        setOpenedSession(sessionId)
        setNativeError(null)
        // 原生容器已经盖回画面上：收起「从浮标展开」的替身卡
        useSurface.getState().finishMorph()
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return
        attempt.current = null
        setOpenedSession('')
        setNativeError(error instanceof Error ? error.message : String(error))
        useSurface.getState().finishMorph()
      })
  }

  // 同一 (插件, 实例, 地址) 只自动开一次窗：解析完成、门放行后触发；
  // 失败不自动重试，留给占位里的「重新打开」，避免无限拉起 Activity。
  useEffect(() => {
    // 会话切换后旧 attempt 不再属于当前前台；旧宿主容器由新 open 复用/折叠，
    // 这里只清本地跟踪，避免旧事件误伤新会话。
    if (phase === 'foreground' && attempt.current && attempt.current.sessionId !== sessionId) {
      attempt.current = null
      setOpenedSession('')
      nativeHiddenRef.current = false
    }
    if (!nativeSiteUrl) {
      // 离开前台（关闭/折叠）后清标记并收掉原生窗口：
      // 否则第二次点入口只会看到占位文案，旧窗口也可能留在后台。
      nativeOpenedRef.current = ''
      // 前台内重新解析时地址可能短暂为空，此时不能把还开着的容器关掉；
      // 只有真的离开前台（折叠/关闭）才收窗并清会话标志。
      if (phase !== 'foreground') {
        setOpenedSession('')
        if (attempt.current) {
          const kind = attempt.current.kind
          attempt.current = null
          // 内嵌会话由宿主子视图自己处理折叠/关闭，前端不再重复调用；
          // 只有旧的独立窗口才需要 fold/close。
          if (kind !== 'embedded') {
            // 折叠：桌面只隐藏窗口（恢复时可复用，不丢浏览状态），Android 关 Activity 保持原语义
            if (phase === 'collapsed') {
              nativeHiddenRef.current = true
              void foldNativeSite()
            } else {
              nativeHiddenRef.current = false
              void closeNativeSite()
            }
          }
        }
      }
      return
    }
    const key = `${sessionId}\u0000${pluginId}\u0000${instanceId}\u0000${nativeSiteUrl}`
    if (nativeOpenedRef.current === key) return
    nativeOpenedRef.current = key
    openNative(nativeSiteUrl)
    // openNative 每次渲染都是新函数，只按身份键触发，不放进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativeSiteUrl, pluginId, instanceId, phase, sessionId])

  // 用户点原生窗口的关闭/返回键：容器已销毁，前台覆盖层一并收口；
  // 若是后台折叠会话被关闭，则只移除对应浮标。
  useEffect(
    () =>
      onNativeSiteClosed((event) => {
        const state = useSurface.getState()
        if (state.phase === 'foreground' && state.pluginId && matchesForeground(state, event)) {
          attempt.current = null
          nativeHiddenRef.current = false
          setOpenedSession('')
          void state.close()
          return
        }
        state.dropCollapsed({
          sessionId: event.sessionId,
          surfaceId: event.surfaceId,
        })
      }),
    [],
  )

  // 用户点原生窗口的最小化：页面保留、回到折叠态（浮标），不是关闭。
  // 若事件属于被新会话替换的旧前台（已提前折叠），只补缩略图，不动新前台。
  useEffect(
    () =>
      onNativeSiteMinimized((event) => {
        const state = useSurface.getState()
        if (!matchesForeground(state, event) || !ownsContainerEvent(state, attempt.current, event)) {
          if (matchesCollapsed(event)) {
            state.updateCollapsedFrame(event.snapshot ?? '', {
              sessionId: event.sessionId,
              surfaceId: event.surfaceId,
            })
          }
          return
        }
        // 页面仍存活：最小化时同步一次插件数据（跟随用户行为）
        void syncSurfacePlugin(event.pluginId, 'minimized')
        setOpenedSession('')
        attempt.current = null
        // 桌面窗口只是隐藏、仍在后台：记下来，真正关闭时要销毁
        nativeHiddenRef.current = true
        // 原生容器只是最小化：保留皮肤与解析状态，点浮标恢复时不再重新解析页面；
        // snapshot 是最小化前抓的页面缩略图，用于「整页吸进浮标」的过渡
        void state.collapse({ keepSkin: true, snapshot: event.snapshot })
      }),
    [],
  )

  // 沉浸页加载或刷新完成：同步一次插件数据（进入页面、点刷新都会触发）
  useEffect(
    () =>
      onNativeSiteLoaded((event) => {
        const state = useSurface.getState()
        const relevant =
          (state.phase === 'foreground' && state.pluginId === event.pluginId) ||
          state.collapsed.some((item) => item.pluginId === event.pluginId)
        if (relevant) void syncSurfacePlugin(event.pluginId, 'loaded')
      }),
    [],
  )

  // 用户请求关闭：先给插件一次退出前同步，再真正关闭对应原生容器
  useEffect(
    () =>
      onNativeSiteCloseRequested((event) => {
        const state = useSurface.getState()
        const targetMatch =
          state.phase === 'foreground' && state.pluginId && matchesForeground(state, event)
        if (!targetMatch) {
          void closeNativeSite({ surfaceId: event.surfaceId, sessionId: event.sessionId })
          return
        }
        void (async () => {
          await syncSurfacePlugin(event.pluginId, 'closing')
          await closeNativeSite({ surfaceId: state.surfaceId, sessionId: state.sessionId })
        })()
      }),
    [],
  )

  // 异步开窗/导航失败：结束 loading，展示可重试的失败态，禁止无限转圈
  useEffect(
    () =>
      onNativeSiteOpenFailed((event) => {
        const state = useSurface.getState()
        const target = attempt.current
        if (!target) return
        const matched =
          (event.surfaceId && target.surfaceId === event.surfaceId) ||
          (event.sessionId && target.sessionId === event.sessionId) ||
          (state.phase === 'foreground' && state.pluginId === event.pluginId)
        if (!matched) return
        attempt.current = null
        setOpenedSession('')
        nativeHiddenRef.current = false
        setNativeError(event.message ?? '沉浸页打开失败')
        useSurface.getState().finishMorph()
      }),
    [],
  )

  // 折叠后用户点浮标「停止」或长按关闭：窗口已隐藏但未销毁，这里补一次关闭，
  // 否则隐藏的 WebviewWindow 会一直留在后台。
  useEffect(() => {
    if (phase !== 'closed' || !nativeHiddenRef.current) return
    nativeHiddenRef.current = false
    void closeNativeSite()
  }, [phase])

  // 兜底：从原生窗口回到 Web 后，若 closed 事件因进程/回调丢失没到达，
  // 1.5s 后仍未离开前台就按关闭收口，避免留下一层看不见的覆盖层。
  useEffect(() => {
    let timer: number | undefined
    function onVisible() {
      window.clearTimeout(timer)
      if (document.visibilityState !== 'visible') return
      const request = attempt.current
      if (!request || request.kind === 'embedded' || request.kind === 'pending') return
      timer = window.setTimeout(() => {
        const state = useSurface.getState()
        if (state.phase !== 'foreground' || state.sessionId !== request.sessionId || attempt.current !== request) return
        setOpenedSession('')
        void useSurface.getState().close()
      }, 1500)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  // 每次进入前台（含折叠后恢复）都重新解析，并走一次原生皮肤门（M3）。
  // 即使插件没有皮肤，也要 set 一次确认旧注册已清理（safeToNavigate）。
  useEffect(() => {
    if (phase !== 'foreground' || needsAuth || !pluginId) return
    let cancelled = false
    setResolving(true)
    void resolveSurface(pluginId, instanceId, route)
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
  }, [phase, needsAuth, pluginId, instanceId, route, sessionId, resolveSurface, prepareSkin])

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

  // 替身卡过渡收尾：关闭或没有原生容器（浏览器调试）时不会走 openNative，
  // 这里直接清掉过渡状态；原生容器路径由 openNative 成功/失败回调清
  useEffect(() => {
    if (phase === 'closed' || (phase === 'foreground' && !shellAvailable)) {
      useSurface.getState().finishMorph()
    }
  }, [phase, shellAvailable])

  if (phase === 'closed' || !pluginId) return collapsedCount > 0 ? <SurfaceBadge /> : null

  // 折叠态（含恢复动画过渡中）不盖壳：只留浮标，壳的顶栏、侧栏、面板都可正常使用
  if (phase === 'collapsed') return <SurfaceBadge />

  // 原生窗口在前台时，宿主**不挂任何覆盖层**：
  // 页面的容器是独立 Activity/子视图，这里再渲染一层全屏遮罩，关掉窗口后
  // 就会被看成"后面还有一个遗留页面"。挂载关系只保留状态与事件。
  //
  // `nativeSession` 覆盖「已开窗，但解析结果/皮肤门短暂变化让地址变空」的空窗：
  // 那一瞬间若插进占位层，关窗后就会残留一页。
  if ((nativeSiteUrl || nativeSession) && !nativeError) return null

  const loading = resolving || !current
  // 原生容器解析/拉起或从折叠恢复期间，宿主保持原界面，不显示全屏占位中间页；
  // 只有无原生壳、解析失败、皮肤阻塞或插件确实没有网页入口时才展示占位/错误文案。
  const pendingNative =
    shellAvailable &&
    !nativeError &&
    !needsAuth &&
    !skinPrompt &&
    skinGate !== 'blocked' &&
    !nativeSiteUrl &&
    !nativeSession &&
    (loading || skinGate === 'idle' || skinGate === 'cleanup-pending')
  if (pendingNative) return null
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
          {nativeSiteUrl ? (
            // 真正的页面在独立窗口/原生容器里，这里不渲染任何占位：
            // 否则关掉窗口的一瞬间会看到「后面还有一个页面」。
            nativeError ? (
              <div className="lb-surface-placeholder">
                {`沉浸页打开失败：${nativeError}`}
                <button type="button" className="lb-btn" onClick={() => openNative(nativeSiteUrl)}>
                  重新打开
                </button>
              </div>
            ) : null
          ) : (
            <div className="lb-surface-placeholder">
              {!shellAvailable
                ? '当前平台不支持沉浸页（请使用 LifeBoard 桌面或 Android 应用）'
                : skinGate === 'blocked'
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
          {/* 退出入口必须常驻：页面通常是别的 origin，焦点在页面里时
              键盘事件不会冒泡到宿主，Esc 只在宿主页面持有焦点时有效。
              按钮放在页面之上，触屏与跨域页面都点得到。 */}
          {actionGroups.map((group) => (
            <div
              key={group.placement}
              // 桌面端页面在独立窗口里、会盖住宿主：按钮改常显（必要时浮在页面之上），
              // 否则无边框窗口没有系统关闭按钮，用户就没有退出路径。
              className={`lb-surface-actions lb-surface-actions--${group.placement}${
                hasDesktopShell() ? ' lb-surface-actions--pinned' : ''
              }`}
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
