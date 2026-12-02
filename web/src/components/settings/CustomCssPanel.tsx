import { useState } from 'react'
import { useAppearance } from '../../store/appearance'
import { CssPreviewOverlay } from './CssPreviewOverlay'
import { SubPage } from './SubPage'
import { ThemePackSection } from './ThemePackSection'

/**
 * 自定义样式子页。
 *
 * 编辑与预览都放在全屏遮罩里完成（见 `CssPreviewOverlay`）：预览内容不可
 * 操作，底部抽屉负责输入。这里只保留入口、当前状态与恢复默认。
 */
export function CustomCssPanel({ onBack }: { onBack: () => void }) {
  const customCss = useAppearance((s) => s.customCss)
  const setCustomCss = useAppearance((s) => s.setCustomCss)
  const setThemePack = useAppearance((s) => s.setThemePack)
  const setThemeBackup = useAppearance((s) => s.setThemeBackup)
  const error = useAppearance((s) => s.error)
  const clearError = useAppearance((s) => s.clearError)

  const [open, setOpen] = useState(false)

  const reset = () => {
    clearError()
    setCustomCss('')
    setThemePack(null)
    setThemeBackup(null)
  }

  return (
    <SubPage title="自定义样式" onBack={onBack}>
      <p className="lb-hint">
        这里粘贴的 CSS 会追加在应用样式之后，可覆盖按钮（<code>.lb-btn</code>）、导航（
        <code>.lb-nav</code>）、卡片（<code>.lb-node-card</code>）等宿主界面。插件网页有独立样式，不受影响。
      </p>
      <p className="lb-hint">
        预览时会打开全屏遮罩，只有底部编辑区可操作，其余内容仅用于观察效果。返回或点「取消」不会保存。
      </p>
      <p className="lb-hint">
        如果样式写坏导致界面无法操作，按 <code>Ctrl+Alt+Shift+R</code> 可清空并立即恢复。
      </p>

      <div className="lb-settings-switchrow">
        <span>
          当前状态
          <span className="lb-hint" style={{ display: 'block' }}>
            {customCss ? `已启用，共 ${customCss.length} 个字符` : '未启用，界面使用默认样式'}
          </span>
        </span>
        <div className="lb-row">
          <button className="lb-btn" onClick={reset} disabled={!customCss}>
            恢复默认
          </button>
          <button className="lb-btn lb-btn-primary" onClick={() => setOpen(true)}>
            打开预览
          </button>
        </div>
      </div>

      <ThemePackSection />

      {error && (
        <div className="lb-form-error" role="alert">
          {error}
        </div>
      )}

      {open && (
        <CssPreviewOverlay
          initialCss={customCss}
          onApply={setCustomCss}
          onClose={() => setOpen(false)}
        />
      )}
    </SubPage>
  )
}
