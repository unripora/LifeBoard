import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { isTauri } from '@tauri-apps/api/core'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { bridge } from '../bridge'
import { Icon, IconRefView } from '../components/Icon'
import { useChrome } from '../store/chrome'
import { enabledTabs, tabPath, usePanels } from '../store/panels'
import { SurfaceHost } from './SurfaceHost'
import { surfaceContainer } from '../surface'
import { TabManagerDialog } from './TabManagerDialog'
import { TaskIndicator } from './TaskIndicator'
import { TopBar, type ShellPlatform } from './TopBar'
import { AndroidTopbarSheet } from './AndroidTopbarSheet'
import { editSessionSnapshot, subscribeEditSession } from './editSession'
import { SurfaceMorph } from './SurfaceMorph'
import { attachTabBarDrag, attachTabSwipe } from './AndroidTabSwipe'
import { defaultTabIcon } from './defaultTabIcon'

/** 侧栏宽度偏好（U5）：存字符串到 settings，与其它设置项同一落库点 */
const NAV_WIDTH_KEY = 'web.nav.width'
const NAV_COLLAPSED_KEY = 'web.nav.collapsed'
const NAV_DEFAULT = 168
const NAV_MIN = 140
const NAV_MAX = 320

/**
 * 运行平台。
 *
 * - Tauri：桌面，渲染自绘顶栏与窗口按钮；
 * - 安卓：不渲染顶栏，页签条在顶部，卡片走常驻通知；
 * - 浏览器 / Docker 等 Web 宿主：不渲染顶栏，header 与窗口外框由宿主自己绘制。
 */
function detectPlatform(): ShellPlatform {
  if (isTauri()) return 'desktop'
  const native = (window as Window & { lifeboardNative?: unknown }).lifeboardNative
  return native != null ? 'android' : 'web'
}

/** 当前运行平台：页面布局（如面板单列判定）也要用，导出供其它页面读取 */
export const PLATFORM: ShellPlatform = detectPlatform()

/**
 * 页签壳（M4）。
 *
 * 导航完全由 `panel.list` 驱动：库里启用了哪些页签，就显示哪些入口。
 * 宽屏（≥840px）与横屏（宽 ≥640px）用左侧竖栏，竖屏窄屏用顶部横栏——
 * 只看宽度会把横屏平板误判成窄屏，所以横屏单独放行。
 *
 * 页签增删改走 `panel.tab.*` 桥方法（M5a），入口在导航末尾的「＋ 页签」按钮。
 */
export function Shell() {
  const data = usePanels((s) => s.data)
  const ready = usePanels((s) => s.ready)
  const error = usePanels((s) => s.error)
  const load = usePanels((s) => s.load)
  const [managerOpen, setManagerOpen] = useState(false)
  const [navWidth, setNavWidth] = useState(NAV_DEFAULT)
  const [navCollapsed, setNavCollapsed] = useState(false)
  const [appIcon, setAppIcon] = useState<string | null>(null)
  const [appIconBroken, setAppIconBroken] = useState(false)
  const tabIcons = useChrome((state) => state.tabIcons)
  const loadChrome = useChrome((state) => state.load)
  const navResize = useRef<{ startX: number; base: number } | null>(null)
  const contentRef = useRef<HTMLElement | null>(null)
  const [sheetOpen, setSheetOpen] = useState(false)
  const navigate = useNavigate()
  const location = useLocation()
  // 上一次渲染的路径与本次页签切换的进入方向（供 CSS 滑入动画选择方向）
  const pageTransitionRef = useRef({ path: location.pathname, className: 'lb-page--fade' })

  useEffect(() => {
    void load()
  }, [load])

  // 本地预览用：浏览器模式不渲染自绘顶栏，点不到入口卡。
  // 带 ?surface=<pluginId> 直接进入覆盖层，方便核对 P0 效果；桌面壳内无此参数不触发。
  useEffect(() => {
    const target = new URLSearchParams(window.location.search).get('surface')
    if (target) void surfaceContainer.open({ pluginId: target })
  }, [])

  useEffect(() => {
    void loadChrome()
  }, [loadChrome])

  // 侧栏品牌图标：取不到或加载失败时回退内置 Logo
  useEffect(() => {
    let cancelled = false
    void bridge
      .call('app.icon', undefined)
      .then((result) => {
        if (!cancelled) setAppIcon(result.dataUri)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  // 侧栏偏好（U5）：读不到就用默认值，不影响其它入口
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [width, collapsed] = await Promise.all([
          bridge.call('settings.get', { key: NAV_WIDTH_KEY }),
          bridge.call('settings.get', { key: NAV_COLLAPSED_KEY }),
        ])
        if (cancelled) return
        const parsed = Number(width)
        if (width && Number.isFinite(parsed)) {
          setNavWidth(Math.min(NAV_MAX, Math.max(NAV_MIN, parsed)))
        }
        setNavCollapsed(collapsed === 'true')
      } catch {
        // 设置读失败不阻塞壳启动
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  function startNavResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (navCollapsed) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    navResize.current = { startX: event.clientX, base: navWidth }
  }

  function moveNavResize(event: ReactPointerEvent<HTMLDivElement>) {
    const info = navResize.current
    if (!info) return
    const next = Math.min(NAV_MAX, Math.max(NAV_MIN, info.base + event.clientX - info.startX))
    setNavWidth(next)
  }

  function endNavResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!navResize.current) return
    navResize.current = null
    const handle = event.currentTarget
    if (handle.hasPointerCapture(event.pointerId)) {
      handle.releasePointerCapture(event.pointerId)
    }
    // 松手才写库：拖动过程每帧落库既慢又没必要
    void bridge
      .call('settings.set', { key: NAV_WIDTH_KEY, value: String(navWidth) })
      .catch(() => undefined)
  }

  function toggleNavCollapsed() {
    const next = !navCollapsed
    setNavCollapsed(next)
    void bridge
      .call('settings.set', { key: NAV_COLLAPSED_KEY, value: next ? 'true' : 'false' })
      .catch(() => undefined)
  }

  // 页签快捷键（S7）：Ctrl+Tab / Ctrl+Shift+Tab 前后切换，Ctrl+1..9 直达。
  // 与 Compose 桌面壳的键位一致；输入框里也生效，因为 Ctrl+数字不是文本编辑操作
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!event.ctrlKey || event.altKey || event.metaKey) return
      const tabs = enabledTabs(usePanels.getState().data)
      if (tabs.length === 0) return

      if (event.key === 'Tab') {
        event.preventDefault()
        const current = tabs.findIndex((tab) => tabPath(tab) === location.pathname)
        const base = current < 0 ? 0 : current
        const step = event.shiftKey ? -1 : 1
        const next = (base + step + tabs.length) % tabs.length
        navigate(tabPath(tabs[next]))
        return
      }

      if (/^[1-9]$/.test(event.key)) {
        const target = tabs[Number(event.key) - 1]
        if (!target) return
        event.preventDefault()
        navigate(tabPath(target))
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [location.pathname, navigate])

  // 手机端左右滑动切换页签：仅在 Android 端生效，且只在页签页（首页）内响应
  useEffect(() => {
    if (PLATFORM !== 'android') return
    return attachTabSwipe(
      () => enabledTabs(usePanels.getState().data).map(tabPath),
      () => location.pathname,
      (path) => navigate(path),
    )
  }, [location.pathname, navigate])

  // 手机端顶部页签条显式横向拖动滚动：不依赖 WebView 原生横向平移
  useEffect(() => {
    if (PLATFORM !== 'android') return
    return attachTabBarDrag()
  }, [])

  // 宿主要求跳转（M9）：通知点击直达插件详情。壳负责把事件落到路由上
  useEffect(() => {
    return bridge.on('app.navigate', (payload) => {
      const route = (payload as { route?: unknown } | null)?.route
      if (typeof route === 'string' && route.startsWith('/')) navigate(route)
    })
  }, [navigate])

  const tabs = enabledTabs(data)
  // 顶栏编辑时下方内容区整体不可交互（滚动/点击均不放到面板）；退出即恢复
  const [, setEditDomainRevision] = useState(0)
  useEffect(() => subscribeEditSession(() => setEditDomainRevision((v) => v + 1)), [])
  const editDomain = editSessionSnapshot()
  const headerEditing = editDomain === 'header'
  const panelEditingAny = editDomain === 'panel'
  // 数据到齐但没有可用页签时，给三个必备入口，避免壳里一片空白
  const fallback = ready && !error && tabs.length === 0
  // 顶部卡片抽屉只在页签页（首页）生效，进入插件详情等子页面不响应下拉
  const onTabPage = tabs.some((tab) => tabPath(tab) === location.pathname)

  // 页签切换方向：仅页签之间切换时区分从左/右滑入；子页面切换走淡入
  if (pageTransitionRef.current.path !== location.pathname) {
    const prevIndex = tabs.findIndex((tab) => tabPath(tab) === pageTransitionRef.current.path)
    const nextIndex = tabs.findIndex((tab) => tabPath(tab) === location.pathname)
    const className =
      prevIndex >= 0 && nextIndex >= 0 && prevIndex !== nextIndex
        ? nextIndex > prevIndex
          ? 'lb-page--from-right'
          : 'lb-page--from-left'
        : 'lb-page--fade'
    pageTransitionRef.current = { path: location.pathname, className }
  }
  // 抽屉展开时页面内容区被锁住滚动，离开页签页必须收起

  // 切换到子页面时收起抽屉，返回页签页不会莫名展开
  useEffect(() => {
    if (!onTabPage) setSheetOpen(false)
  }, [onTabPage])

  // 切页签后内容区回到顶部：.lb-content 是常驻节点，不重置会把上个页签的
  // 滚动位置带过来；落到顶部以下的页面再下拉也唤不出抽屉
  useEffect(() => {
    const element = contentRef.current
    if (element) element.scrollTop = 0
  }, [location.pathname])

  // 滚动条只在滚动时出现：滚动期间挂 data-scrolling，停止约 0.7s 后移除交由 CSS 淡出
  useEffect(() => {
    const element = contentRef.current
    if (!element) return
    let timer: number | undefined
    const onScroll = () => {
      element.dataset.scrolling = 'true'
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        delete element.dataset.scrolling
      }, 700)
    }
    element.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.clearTimeout(timer)
      element.removeEventListener('scroll', onScroll)
      delete element.dataset.scrolling
    }
  }, [])

  return (
    <div
      className="lb-shell"
      data-nav-collapsed={navCollapsed ? 'true' : 'false'}
      data-platform={PLATFORM}
      data-topdeck={PLATFORM === 'android' && sheetOpen ? 'true' : undefined}
      style={{ '--nav-width': `${navWidth}px` } as CSSProperties}
    >
      <TopBar platform={PLATFORM} />

      <div className="lb-body">
        {PLATFORM === 'android' && (
          <AndroidTopbarSheet
            open={sheetOpen && onTabPage}
            onOpen={onTabPage && !panelEditingAny ? () => setSheetOpen(true) : () => undefined}
            onClose={() => setSheetOpen(false)}
            enabled={onTabPage && !panelEditingAny}
          />
        )}

        <nav className="lb-nav" aria-label="页签">
          <div className="lb-brand" title="LifeBoard">
            <span className="lb-brand-mark" aria-hidden="true">
              {appIcon && !appIconBroken ? (
                <img src={appIcon} alt="" onError={() => setAppIconBroken(true)} />
              ) : (
                <Icon name="logo" size={22} />
              )}
            </span>
            <span className="lb-brand-full">LifeBoard</span>
          </div>

          <div className="lb-navlist">
            {tabs.map((tab) => (
              <NavItem
                key={tab.tabId}
                to={tabPath(tab)}
                label={tab.name}
                icon={tabIcons[tab.tabId] ?? defaultTabIcon(tab.route)}
              />
            ))}

            {!ready && (
              <>
                <span className="lb-navitem lb-navitem-muted">面板</span>
                <span className="lb-navitem lb-navitem-muted">插件</span>
                <span className="lb-navitem lb-navitem-muted">设置</span>
              </>
            )}

            {fallback && (
              <>
                <NavItem to="/panel/builtin_panel" label="面板" icon="builtin:panel" />
                <NavItem to="/plugins" label="插件" icon="builtin:plugin" />
                <NavItem to="/settings" label="设置" icon="builtin:settings" />
              </>
            )}

            {error && (
              <button
                className="lb-navitem lb-navitem-error"
                onClick={() => void load()}
                title={error}
              >
                <Icon name="debug" size={18} className="lb-nav-icon" />
                <span className="lb-nav-label">读取页签失败，点击重试</span>
              </button>
            )}

            {ready && !error && (
              <button
                className="lb-navitem lb-navitem-action"
                onClick={() => setManagerOpen(true)}
                title="新建、改名、排序或隐藏页签"
              >
                <Icon name="plus" size={18} className="lb-nav-icon" />
                <span className="lb-nav-label">页签</span>
              </button>
            )}
          </div>

          {/* 任务指示环（S1）：位置与 Compose 桌面壳一致，放在页签行右端 */}
          <div className="lb-navactions">
            <TaskIndicator />
          </div>

          <button
            className="lb-nav-toggle"
            onClick={toggleNavCollapsed}
            title={navCollapsed ? '展开侧栏' : '收起侧栏'}
            aria-label={navCollapsed ? '展开侧栏' : '收起侧栏'}
          >
            {navCollapsed ? '»' : '«'}
          </button>

          {!bridge.isNative() && <span className="lb-badge">浏览器调试模式</span>}

          {/* 拖拽条只用于宽屏竖栏，窄屏由 CSS 隐藏 */}
          <div
            className="lb-nav-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整侧栏宽度"
            onPointerDown={startNavResize}
            onPointerMove={moveNavResize}
            onPointerUp={endNavResize}
            onPointerCancel={endNavResize}
          />
        </nav>

        <main
          className="lb-content"
          ref={contentRef}
          data-locked-by={headerEditing ? 'header' : undefined}
          aria-disabled={headerEditing || undefined}
        >
          <div
            key={location.pathname}
            className={`lb-page ${pageTransitionRef.current.className}`}
          >
            <Outlet />
          </div>
        </main>
      </div>

      {managerOpen && <TabManagerDialog onClose={() => setManagerOpen(false)} />}

      {/* 点抽屉外区域收起；卡片区已把点击拦在自己的范围内 */}
      {PLATFORM === 'android' && sheetOpen && onTabPage && (
        <button
          type="button"
          className="lb-topdeck-backdrop"
          aria-label="收起卡片"
          onClick={() => setSheetOpen(false)}
        />
      )}

      {/* 沉浸式覆盖层：单实例、铺满视口，状态由 store/surface 驱动 */}
      <SurfaceHost />
      {/* 沉浸页折叠/恢复的替身卡过渡（纯 CSS 动画，层级在浮标下方） */}
      <SurfaceMorph />
    </div>
  )
}

function NavItem({
  to,
  label,
  icon,
}: {
  to: string
  label: string
  icon?: string | null
}) {
  return (
    <NavLink
      to={to}
      end
      title={label}
      className={({ isActive }) => (isActive ? 'lb-navitem lb-navitem-active' : 'lb-navitem')}
    >
      {icon ? (
        <IconRefView value={icon} size={18} className="lb-nav-icon" />
      ) : null}
      <span className="lb-nav-label">{label}</span>
      {!icon && (
        <span className="lb-nav-initial" aria-hidden="true">
          {label.slice(0, 1)}
        </span>
      )}
    </NavLink>
  )
}
