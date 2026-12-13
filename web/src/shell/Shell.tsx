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
import { AndroidTopbarSheet, PULL_TRIGGER } from './AndroidTopbarSheet'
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
  const shellRef = useRef<HTMLDivElement | null>(null)
  const [sheetOpen, setSheetOpen] = useState(false)
  const navigate = useNavigate()
  const location = useLocation()

  useEffect(() => {
    void load()
  }, [load])

  // Android 没有顶栏：列表滑到顶部后继续下拉，把整个壳向下拖出顶部卡片区。
  // 拖动过程实时跟随手指（带阻尼），松手后按位移决定展开还是回弹；
  // 只看 lb-content 的 scrollTop，页面内部滚动时不会误触。
  useEffect(() => {
    if (PLATFORM !== 'android' || sheetOpen) return
    let startY: number | null = null
    // 已进入下拉手势，后续 move 由这里接管
    let pulling = false
    // 最后一帧的实际位移，决定松手后是展开还是回弹
    let lastOffset = 0
    const applyOffset = (offset: number) => {
      const shell = shellRef.current
      if (shell) shell.style.transform = offset > 0 ? `translate3d(0, ${offset}px, 0)` : ''
    }
    const onTouchStart = (event: TouchEvent) => {
      const scroller = contentRef.current
      if (!scroller || scroller.scrollTop > 0) {
        startY = null
        return
      }
      startY = event.touches[0]?.clientY ?? null
      pulling = false
    }
    const onTouchMove = (event: TouchEvent) => {
      if (startY == null) return
      const scroller = contentRef.current
      // 内容开始滚动就放弃这次下拉，避免滚动与回弹互相拉扯
      if (!scroller || scroller.scrollTop > 0) {
        startY = null
        applyOffset(0)
        return
      }
      const raw = (event.touches[0]?.clientY ?? startY) - startY
      if (raw <= 0) return
      pulling = true
      // 超过阈值后放慢，避免页面被拉出过长空白
      const offset = raw <= PULL_TRIGGER ? raw : PULL_TRIGGER + (raw - PULL_TRIGGER) * 0.4
      lastOffset = Math.min(offset, 160)
      applyOffset(lastOffset)
    }
    const onTouchEnd = () => {
      if (startY == null) return
      const shell = shellRef.current
      // 过渡：从当前位移平滑回到原位/展开位
      if (shell) {
        shell.classList.add('lb-shell-anim')
        applyOffset(0)
        window.setTimeout(() => shell.classList.remove('lb-shell-anim'), 220)
      }
      if (pulling && lastOffset >= PULL_TRIGGER) setSheetOpen(true)
      startY = null
      pulling = false
      lastOffset = 0
    }
    window.addEventListener('touchstart', onTouchStart, { passive: true })
    window.addEventListener('touchmove', onTouchMove, { passive: true })
    window.addEventListener('touchend', onTouchEnd, { passive: true })
    window.addEventListener('touchcancel', onTouchEnd, { passive: true })
    return () => {
      applyOffset(0)
      window.removeEventListener('touchstart', onTouchStart)
      window.removeEventListener('touchmove', onTouchMove)
      window.removeEventListener('touchend', onTouchEnd)
      window.removeEventListener('touchcancel', onTouchEnd)
    }
  }, [sheetOpen])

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

  // 宿主要求跳转（M9）：通知点击直达插件详情。壳负责把事件落到路由上
  useEffect(() => {
    return bridge.on('app.navigate', (payload) => {
      const route = (payload as { route?: unknown } | null)?.route
      if (typeof route === 'string' && route.startsWith('/')) navigate(route)
    })
  }, [navigate])

  const tabs = enabledTabs(data)
  // 数据到齐但没有可用页签时，给三个必备入口，避免壳里一片空白
  const fallback = ready && !error && tabs.length === 0

  return (
    <div
      ref={shellRef}
      className="lb-shell"
      data-nav-collapsed={navCollapsed ? 'true' : 'false'}
      data-platform={PLATFORM}
      data-topdeck={PLATFORM === 'android' && sheetOpen ? 'true' : undefined}
      style={{ '--nav-width': `${navWidth}px` } as CSSProperties}
    >
      <TopBar platform={PLATFORM} />

      <div className="lb-body">
        {PLATFORM === 'android' && (
          <AndroidTopbarSheet open={sheetOpen} onClose={() => setSheetOpen(false)} />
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

        <main className="lb-content" ref={contentRef}>
          <Outlet />
        </main>
      </div>

      {managerOpen && <TabManagerDialog onClose={() => setManagerOpen(false)} />}

      {/* 点抽屉外区域收起；卡片区已把点击拦在自己的范围内 */}
      {PLATFORM === 'android' && sheetOpen && (
        <button
          type="button"
          className="lb-topdeck-backdrop"
          aria-label="收起卡片"
          onClick={() => setSheetOpen(false)}
        />
      )}

      {/* 沉浸式覆盖层：单实例、铺满视口，状态由 store/surface 驱动 */}
      <SurfaceHost />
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
