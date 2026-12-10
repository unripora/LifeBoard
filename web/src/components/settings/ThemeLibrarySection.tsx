import { useState } from 'react'
import { useAppearance } from '../../store/appearance'
import { samePalette } from '../../theme/palette'
import type { SavedTheme } from '../../theme/userThemes'
import { HintTip } from './HintTip'

/**
 * 我的主题：把当前自定义 CSS 与配色存成命名主题，之后一键切换。
 *
 * 「使用中」不单独存状态，而是按「CSS 与配色都与主题一致」推导：
 * 手动改过样式或色盘后自然不再高亮，用户能看出当前配置还没保存。
 */
export function ThemeLibrarySection() {
  const themes = useAppearance((s) => s.themes)
  const customCss = useAppearance((s) => s.customCss)
  const customPalette = useAppearance((s) => s.customPalette)
  const customPaletteEnabled = useAppearance((s) => s.customPaletteEnabled)
  const applySavedTheme = useAppearance((s) => s.applySavedTheme)
  const saveTheme = useAppearance((s) => s.saveTheme)
  const renameTheme = useAppearance((s) => s.renameTheme)
  const deleteTheme = useAppearance((s) => s.deleteTheme)

  const [editor, setEditor] = useState<{ mode: 'save' | 'rename'; id?: string } | null>(null)
  const [name, setName] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<SavedTheme | null>(null)

  const active =
    themes.find(
      (theme) =>
        theme.css === customCss &&
        theme.paletteEnabled === customPaletteEnabled &&
        samePalette(theme.palette, customPalette),
    ) ?? null
  // 有自定义 CSS，或开启了自定义配色，才算有内容可存
  const hasContent = customCss.trim().length > 0 || customPaletteEnabled
  const unsaved = hasContent && active === null

  function openSave() {
    setEditor({ mode: 'save' })
    setName('')
    setFormError(null)
  }

  function openRename(theme: SavedTheme) {
    setEditor({ mode: 'rename', id: theme.id })
    setName(theme.name)
    setFormError(null)
  }

  function submitEditor() {
    if (!editor) return
    const error =
      editor.mode === 'save' ? saveTheme(name) : renameTheme(editor.id ?? '', name)
    if (error) {
      setFormError(error)
      return
    }
    setEditor(null)
  }

  return (
    <>
      <div className="lb-settings-block-head">
        <div className="lb-section-heading">我的主题</div>
        <HintTip text="把当前自定义 CSS 与配色存成一套命名主题，之后可以像默认色系一样一键切换。同名保存会覆盖更新。" />
      </div>

      {themes.length === 0 ? (
        <div className="lb-card-muted">还没有保存的主题。调好 CSS 或配色后点下面的按钮存成一套。</div>
      ) : (
        <div className="lb-stack-2">
          {themes.map((theme) => (
            <div key={theme.id} className="lb-plugin-row">
              <div className="lb-plugin-main">
                <div className="lb-plugin-title">
                  <strong>{theme.name}</strong>
                  {theme.paletteEnabled && <span className="lb-pill">含配色</span>}
                  {active?.id === theme.id && (
                    <span className="lb-pill lb-pill-warn">使用中</span>
                  )}
                </div>
                <div className="lb-card-muted">
                  {formatDate(theme.updatedAt)}
                  {theme.css.trim() ? ` · ${theme.css.length} 字符` : ' · 仅配色'}
                </div>
              </div>
              <div className="lb-plugin-actions">
                <button
                  className="lb-btn lb-btn-primary"
                  onClick={() => applySavedTheme(theme)}
                  disabled={active?.id === theme.id}
                >
                  应用
                </button>
                <button className="lb-btn" onClick={() => openRename(theme)}>
                  重命名
                </button>
                <button className="lb-btn lb-btn-danger" onClick={() => setPendingDelete(theme)}>
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="lb-row">
        <button className="lb-btn lb-btn-primary" onClick={openSave} disabled={!hasContent}>
          保存当前外观为主题
        </button>
        {unsaved && <span className="lb-hint">当前外观还没保存</span>}
      </div>

      {editor && (
        <div
          className="lb-modal"
          role="dialog"
          aria-modal="true"
          aria-label={editor.mode === 'save' ? '保存主题' : '重命名主题'}
          onClick={() => setEditor(null)}
        >
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>{editor.mode === 'save' ? '保存为我的主题' : '重命名主题'}</strong>
              <button className="lb-btn lb-btn-ghost" onClick={() => setEditor(null)}>
                关闭
              </button>
            </div>
            {editor.mode === 'save' && (
              <p className="lb-hint">
                会连同当前 CSS 与配色一起保存；同名主题会被覆盖更新，不会新增一条。
              </p>
            )}
            <label className="lb-field">
              <span>主题名称</span>
              <input
                className="lb-input"
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') submitEditor()
                }}
                placeholder="例如：暖色护眼"
              />
            </label>
            {formError && <div className="lb-form-error">{formError}</div>}
            <div className="lb-modal-actions">
              <button className="lb-btn" onClick={() => setEditor(null)}>
                取消
              </button>
              <button className="lb-btn lb-btn-primary" onClick={submitEditor} disabled={!name.trim()}>
                {editor.mode === 'save' ? '保存' : '重命名'}
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingDelete && (
        <div
          className="lb-modal"
          role="dialog"
          aria-modal="true"
          aria-label="删除主题"
          onClick={() => setPendingDelete(null)}
        >
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>删除主题？</strong>
            </div>
            <div className="lb-card-muted">
              「{pendingDelete.name}」会从主题库移除，当前界面样式不会改变。
            </div>
            <div className="lb-modal-actions">
              <button
                className="lb-btn lb-btn-danger"
                onClick={() => {
                  deleteTheme(pendingDelete.id)
                  setPendingDelete(null)
                }}
              >
                删除
              </button>
              <button className="lb-btn" onClick={() => setPendingDelete(null)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function formatDate(timestamp: number): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '未知时间'
  return date.toLocaleDateString()
}
