import { useState } from 'react'
import type { ThemeMode } from '../../bridge/types'
import { useAppearance } from '../../store/appearance'
import { CssPreviewOverlay } from './CssPreviewOverlay'
import { HintTip } from './HintTip'
import { PaletteEditor } from './PaletteEditor'
import { SubPage } from './SubPage'
import { ThemeLibrarySection } from './ThemeLibrarySection'
import { ThemePackSection } from './ThemePackSection'

const MODE_LABELS: Record<ThemeMode, string> = {
  SYSTEM: '跟随系统',
  LIGHT: '白天',
  DARK: '黑夜',
}

/**
 * 自定义主题子页。
 *
 * 配色与自定义 CSS 是同一件事的两个部分，集中在一页里调：
 * 上面挑色，下面写 CSS，底部「我的主题」把两者一起存成命名主题。
 *
 * 每个主题独立成块，说明文字收进问号（桌面悬浮、手机点击），
 * 避免长段落把标题和操作项挤在一起。
 */
export function CustomThemePanel({ onBack }: { onBack: () => void }) {
  const mode = useAppearance((s) => s.mode)
  const setMode = useAppearance((s) => s.setMode)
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
      <section className="lb-settings-block">
        <div className="lb-settings-block-head">
          <div className="lb-section-heading">明暗模式</div>
          <HintTip text="不跟随系统也没问题：应用自带完整的深色配色，不会出现系统强制深色导致字看不清的情况。" />
        </div>
        <div className="lb-row-wrap">
          {(Object.keys(MODE_LABELS) as ThemeMode[]).map((option) => (
            <button
              key={option}
              className={
                mode === option ? 'lb-btn lb-btn-primary lb-btn-pill' : 'lb-btn lb-btn-pill'
              }
              onClick={() => setMode(option)}
            >
              {MODE_LABELS[option]}
            </button>
          ))}
        </div>
      </section>

      <section className="lb-settings-block">
        <div className="lb-settings-block-head">
          <div className="lb-section-heading">配色</div>
          <HintTip text="从色盘挑 8 个基础色，其余令牌（对比文字、容器、边框、图表色）自动派生。浅色与深色分别设置。" />
        </div>
        <PaletteEditor />
      </section>

      <section className="lb-settings-block">
        <div className="lb-settings-block-head">
          <div className="lb-section-heading">自定义 CSS</div>
          <HintTip text="这里的 CSS 会追加在应用样式之后，可覆盖按钮（.lb-btn）、导航（.lb-nav）、卡片（.lb-node-card）等宿主界面；插件网页有独立样式，不受影响。若样式写坏导致界面无法操作，按 Ctrl+Alt+Shift+R 可清空并立即恢复。" />
        </div>
        <p className="lb-hint">
          预览会打开全屏遮罩，只有底部编辑区可操作；返回或点「取消」不会保存。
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
      </section>

      <section className="lb-settings-block">
        <ThemeLibrarySection />
      </section>

      <section className="lb-settings-block">
        <ThemePackSection />
      </section>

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
