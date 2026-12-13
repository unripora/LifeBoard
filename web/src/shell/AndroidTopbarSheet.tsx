import { useEffect, useRef, useState } from 'react'
import { TopbarCards } from './TopbarCards'

/** 顶部把手条高度 */
const HEAD_H = 28
/** 卡片区高度上限，给内容区留出可操作空间 */
const DECK_MAX = 340
/** 下拉多少像素算一次有效下拉，Shell 的手势与抽屉共用同一阈值 */
export const PULL_TRIGGER = 56

/**
 * Android 顶部卡片抽屉。
 *
 * 与旧版「半屏浮层」不同：不画遮罩、不做浮层，而是把 head 卡片区放在壳的
 * 顶部、页签条之上；展开时整块壳（页签条 + 内容区）一起向下平移，视觉上
 * 就是页面被手指拖下来，而不是弹窗盖上去。
 *
 * 收起时高度为 0，不占位也不参与布局。
 */
export function AndroidTopbarSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const [bodyHeight, setBodyHeight] = useState(120)

  // 量内容实际高度：卡片少的插件只占自身高度，不留大片空白
  useEffect(() => {
    if (!open) return
    const element = bodyRef.current
    if (!element) return
    const measure = () => {
      const limit = Math.min(Math.round(window.innerHeight * 0.52), DECK_MAX)
      setBodyHeight(Math.max(Math.min(element.scrollHeight, limit), 60))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [open])

  // 展开时 Esc 收起，锁住内容区滚动，避免滚动与回弹打架
  useEffect(() => {
    if (!open) return
    const root = document.documentElement
    root.classList.add('lb-topdeck-open')
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      root.classList.remove('lb-topdeck-open')
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open, onClose])

  return (
    <div
      className="lb-topdeck"
      data-open={open ? 'true' : 'false'}
      aria-hidden={open ? undefined : true}
      style={{ height: open ? `${HEAD_H + bodyHeight}px` : '0px' }}
    >
      <div className="lb-topdeck-head">
        <span className="lb-topdeck-grip" aria-hidden="true" />
        <button type="button" className="lb-topdeck-close" onClick={onClose}>
          收起
        </button>
      </div>
      <div ref={bodyRef} className="lb-topdeck-body" style={{ height: `${bodyHeight}px` }}>
        {open && <TopbarCards showEditButton={false} />}
      </div>
    </div>
  )
}
