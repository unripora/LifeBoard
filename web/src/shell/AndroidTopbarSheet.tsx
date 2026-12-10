import { useEffect } from 'react'
import { TopbarCards } from './TopbarCards'

/**
 * Android 半屏卡片抽屉。
 *
 * 顶栏只在桌面壳（Tauri）渲染，Android 上原本完全没有卡片区。
 * 这里把桌面同一套 `TopbarCards` 放进半屏：内容来源、点按行为、
 * 编辑排序逻辑都与桌面一致，只是入口改成「列表滑到顶部继续下拉」。
 */
export function AndroidTopbarSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  // 打开时锁住背景滚动，避免半屏后面的列表跟着动
  useEffect(() => {
    if (!open) return
    const root = document.documentElement
    root.classList.add('lb-sheet-lock')
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      root.classList.remove('lb-sheet-lock')
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open, onClose])

  if (!open) return null

  return (
    <div className="lb-sheet-backdrop" onClick={onClose}>
      <section
        className="lb-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="顶栏卡片"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="lb-sheet-head">
          <span className="lb-sheet-grip" aria-hidden="true" />
          <span className="lb-sheet-title">卡片</span>
          <button type="button" className="lb-sheet-close" onClick={onClose} aria-label="收起卡片面板">
            收起
          </button>
        </header>
        <div className="lb-sheet-body">
          <TopbarCards />
        </div>
      </section>
    </div>
  )
}
