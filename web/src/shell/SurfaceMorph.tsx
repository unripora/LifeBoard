import { useEffect, useLayoutEffect, useRef, type CSSProperties } from 'react'
import { Icon } from '../components/Icon'
import { usePlugins } from '../store/plugins'
import { useSurface } from '../store/surface'
import { resolveSurfaceIdentity } from './surfaceIdentity'

/** 浮标方块尺寸与圆角：与 `.lb-surface-badge--collapsed` 的 CSS 一致 */
const BADGE_SIZE = 56
const BADGE_RADIUS = 16
/** 恢复动画结束后等待原生容器接管的兜底时间（正常由 SurfaceHost 清掉过渡） */
const HANDOFF_FALLBACK_MS = 3000

/** 读元素实际生效的动画时长（自定义 CSS 可能改时长/关掉动画），用于驱动完成回调 */
function animationMs(element: HTMLElement): number {
  const style = getComputedStyle(element)
  if (!style.animationName || style.animationName === 'none') return 0
  const toMs = (raw: string) => {
    const text = raw.trim()
    const value = Number.parseFloat(text)
    if (!Number.isFinite(value)) return 0
    return text.endsWith('ms') ? value : value * 1000
  }
  const durations = style.animationDuration.split(',').map(toMs)
  const delays = style.animationDelay.split(',').map(toMs)
  return Math.max(0, Math.max(...durations) + Math.max(...delays))
}

/**
 * 沉浸页折叠 / 恢复的替身卡过渡（纯 CSS 动画，Android 与桌面共用）。
 *
 * 原生沉浸容器退到后台时，主壳用一张全屏替身卡缩进浮标位置（collapse）；
 * 点浮标时从浮标位置反向展开回全屏（resume），动画结束再切回前台 / 拉起原生容器。
 * 动画由 CSS 驱动（transform + opacity，不引入 JS 逐帧），用户可在自定义 CSS
 * 里覆盖类名或变量替换/关闭；完成时机按计算后的 animation-duration 同步。
 */
export function SurfaceMorph() {
  const morph = useSurface((s) => s.morph)
  const storeBadgePos = useSurface((s) => s.badgePos)
  const pluginId = morph?.pluginId ?? null
  const label = morph?.pluginLabel ?? null
  const icon = morph?.pluginIcon ?? null
  const badgePos = morph?.badgePos ?? storeBadgePos
  const pluginPage = usePlugins((s) => s.page)
  const loadPlugins = usePlugins((s) => s.load)
  const cardRef = useRef<HTMLDivElement>(null)
  const handoffTimer = useRef<number | null>(null)

  useEffect(() => {
    if (morph && pluginId && !pluginPage) void loadPlugins()
  }, [morph, pluginId, pluginPage, loadPlugins])

  useEffect(() => {
    return () => {
      if (handoffTimer.current != null) {
        window.clearTimeout(handoffTimer.current)
        handoffTimer.current = null
      }
    }
  }, [])

  // 动画结束（或自定义 CSS 关掉了动画）后收尾；layout effect 保证 0 时长时首帧前就完成
  const morphId = morph?.id ?? 0
  const morphKind = morph?.kind ?? null
  useLayoutEffect(() => {
    if (!morphId || !morphKind) return
    const element = cardRef.current
    if (!element) return
    let done = false
    const complete = (immediate: boolean) => {
      if (done) return
      done = true
      const state = useSurface.getState()
      if (morphKind === 'collapse') {
        state.finishMorph()
        return
      }
      state.finishResume()
      if (immediate) {
        // 动画被关闭（prefers-reduced-motion / 用户 CSS animation: none）：
        // 不展示整屏替身卡占位，直接交还界面
        state.finishMorph()
        return
      }
      // 原生容器正常会在 openNative 回调里清掉过渡；兜底防异常路径残留
      handoffTimer.current = window.setTimeout(() => {
        handoffTimer.current = null
        useSurface.getState().finishMorph()
      }, HANDOFF_FALLBACK_MS)
    }
    const duration = animationMs(element)
    if (duration <= 0) {
      complete(true)
      return
    }
    const handleEnd = () => complete(false)
    const timer = window.setTimeout(handleEnd, duration + 80)
    element.addEventListener('animationend', handleEnd)
    return () => {
      window.clearTimeout(timer)
      element.removeEventListener('animationend', handleEnd)
    }
  }, [morphId, morphKind])

  if (!morph || !morph.pluginId) return null

  // 目标浮标矩形：与 SurfaceBadge 的 right/top 定位口径一致（56×56 方块）
  const width = Math.max(window.innerWidth, 1)
  const height = Math.max(window.innerHeight, 1)
  const left = Math.max(0, width - badgePos.right - BADGE_SIZE)
  const top = Math.max(0, badgePos.top)
  const sx = BADGE_SIZE / width
  const sy = BADGE_SIZE / height
  // 非等比缩放下，用椭圆圆角反推：本地 rx*sx = ry*sy = 16px，缩到浮标时视觉圆角与浮标一致
  const radiusX = Math.round(BADGE_RADIUS / sx)
  const radiusY = Math.round(BADGE_RADIUS / sy)

  const identity = resolveSurfaceIdentity(pluginPage, morph.pluginId, label, icon)
  const style = {
    '--lb-morph-x': `${left}px`,
    '--lb-morph-y': `${top}px`,
    '--lb-morph-sx': String(sx),
    '--lb-morph-sy': String(sy),
    '--lb-morph-radius-x': `${radiusX}px`,
    '--lb-morph-radius-y': `${radiusY}px`,
  } as CSSProperties

  return (
    <div
      key={morph.id}
      ref={cardRef}
      className={`lb-surface-morph lb-surface-morph--${morph.kind}`}
      style={style}
      aria-hidden="true"
    >
      {morph.image ? (
        <img className="lb-surface-morph-shot" src={morph.image} alt="" draggable={false} />
      ) : (
        <div className="lb-surface-morph-inner">
          <span className="lb-surface-morph-mark">
            {identity.logo ? (
              <img className="lb-surface-morph-logo" src={identity.logo} alt="" />
            ) : identity.iconName ? (
              <Icon name={identity.iconName} size={30} />
            ) : (
              <span className="lb-surface-morph-initial">{identity.initial}</span>
            )}
          </span>
          <span className="lb-surface-morph-name">{identity.name}</span>
        </div>
      )}
    </div>
  )
}
