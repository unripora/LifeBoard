import { useState } from 'react'
import { useAppearance } from '../../store/appearance'
import { CssPreviewOverlay } from './CssPreviewOverlay'
import { PaletteEditor } from './PaletteEditor'
import { SubPage } from './SubPage'
import { ThemeLibrarySection } from './ThemeLibrarySection'
import { ThemePackSection } from './ThemePackSection'

/**
 * 自定义主题子页。
 *
 * 配色与自定义 CSS 是同一件事的两个部分，集中在一页里调：
 * 上面挑色，下面写 CSS，底部「我的主题」把两者一起存成命名主题。
 */
export function CustomThemePanel({ onBack }: { onBack: () => void }) {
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
    <SubPage title="自定义主题" onBack={onBack}>
      <div className="lb-section-heading">配色</div>
      <p className="lb-hint">
        从色盘挑 8 个基础色，其余令牌（对比文字、容器、边框、图表色）自动派生。浅色与深色分别设置。
      </p>
      <PaletteEditor />

      <div className="lb-divider-top lb-mt-4">
        <div className="lb-section-heading">自定义 CSS</div>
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
          <div className="lb-stack-xs">
            <span>当前状态</span>
            <span className="lb-hint">
              {customCss ? `已启用，共 ${customCss.length} 个字符` : '未启用，界面使用默认样式'}
            </span>
          </div>
          <div className="lb-row">
            <button className="lb-btn" onClick={reset} disabled={!customCss}>
              恢复默认
            </button>
            <button className="lb-btn lb-btn-primary" onClick={() => setOpen(true)}>
              打开预览
            </button>
          </div>
        </div>
      </div>

      <ThemeLibrarySection />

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
