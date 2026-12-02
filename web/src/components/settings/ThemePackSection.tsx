import { useState } from 'react'
import { useAppearance } from '../../store/appearance'
import {
  packMeta,
  parseThemePack,
  serializeThemePack,
  THEME_PACK_API_VERSION,
  type ThemePack,
} from '../../theme/themePack'
import { CssPreviewOverlay } from './CssPreviewOverlay'

/**
 * 主题包导入 / 导出。
 *
 * 主题包与自定义样式共用 `custom_css`：导入只负责把包里的 CSS 写进去，
 * 元信息单独存 `theme_pack`。导入前强制走一次预览，避免直接覆盖后界面不可用。
 */
export function ThemePackSection() {
  const customCss = useAppearance((s) => s.customCss)
  const setCustomCss = useAppearance((s) => s.setCustomCss)
  const themePack = useAppearance((s) => s.themePack)
  const setThemePack = useAppearance((s) => s.setThemePack)
  const themeBackup = useAppearance((s) => s.themeBackup)
  const setThemeBackup = useAppearance((s) => s.setThemeBackup)

  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState('')
  const [importError, setImportError] = useState<string | null>(null)
  const [pending, setPending] = useState<ThemePack | null>(null)

  const [exportOpen, setExportOpen] = useState(false)
  const [exportName, setExportName] = useState('')
  const [exportAuthor, setExportAuthor] = useState('')
  const [exportDescription, setExportDescription] = useState('')
  const [exportNotice, setExportNotice] = useState<string | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)

  function openImport() {
    setImportError(null)
    setImportText('')
    setImportOpen(true)
  }

  function openExport() {
    setExportNotice(null)
    setExportError(null)
    setExportName(themePack?.name ?? '我的 LifeBoard 主题')
    setExportAuthor(themePack?.author ?? '')
    setExportDescription(themePack?.description ?? '')
    setExportOpen(true)
  }

  function previewImport() {
    const result = parseThemePack(importText)
    if (!result.ok) {
      setImportError(result.error)
      return
    }
    setImportError(null)
    setPending(result.pack)
  }

  function applyPending(css: string) {
    if (!pending) return
    // 先留一份导入前快照，导入后可以一键撤销
    setThemeBackup({ css: customCss, pack: themePack })
    setThemePack(packMeta({ ...pending, css }))
    setCustomCss(css)
    setPending(null)
    setImportOpen(false)
    setImportText('')
  }

  function undoImport() {
    if (!themeBackup) return
    setCustomCss(themeBackup.css)
    setThemePack(themeBackup.pack)
    setThemeBackup(null)
  }

  async function copyExport() {
    setExportError(null)
    setExportNotice(null)
    const pack: ThemePack = {
      name: exportName.trim() || '未命名主题',
      author: exportAuthor.trim() || undefined,
      version: 1,
      description: exportDescription.trim() || undefined,
      apiVersion: THEME_PACK_API_VERSION,
      css: customCss,
    }
    try {
      if (!navigator.clipboard) throw new Error('当前环境不支持剪贴板')
      await navigator.clipboard.writeText(serializeThemePack(pack))
      setExportNotice('已复制到剪贴板，粘贴给对方即可')
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <>
      <div className="lb-section-heading">主题包</div>
      <p className="lb-hint">
        主题包是带名称和作者的 CSS JSON，适合分享。导入会覆盖当前自定义样式，但会先进入预览确认。
      </p>

      <div className="lb-settings-switchrow">
        <span>
          当前主题
          <span className="lb-hint" style={{ display: 'block' }}>
            {themePack
              ? `${themePack.name}${themePack.author ? ` · ${themePack.author}` : ''}`
              : '未使用主题包'}
          </span>
        </span>
        <div className="lb-row">
          <button className="lb-btn" onClick={openImport}>
            导入
          </button>
          <button className="lb-btn lb-btn-primary" onClick={openExport} disabled={!customCss}>
            导出当前样式
          </button>
        </div>
      </div>

      {themeBackup && (
        <div className="lb-settings-switchrow">
          <span>
            可撤销上次导入
            <span className="lb-hint" style={{ display: 'block' }}>
              {themeBackup.pack
                ? `恢复为「${themeBackup.pack.name}」`
                : themeBackup.css
                  ? '恢复为导入前的自定义样式'
                  : '恢复为默认样式'}
            </span>
          </span>
          <button className="lb-btn" onClick={undoImport}>
            撤销导入
          </button>
        </div>
      )}

      {importOpen && (
        <div
          className="lb-modal"
          role="dialog"
          aria-modal="true"
          aria-label="导入主题包"
          onClick={() => setImportOpen(false)}
        >
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>导入主题包</strong>
              <button className="lb-btn lb-btn-ghost" onClick={() => setImportOpen(false)}>
                关闭
              </button>
            </div>
            <p className="lb-hint">粘贴对方发来的主题包 JSON。点「预览并导入」后先看效果，再决定应用。</p>
            <div className="lb-field">
              <textarea
                className="lb-input lb-textarea"
                value={importText}
                spellCheck={false}
                onChange={(event) => setImportText(event.target.value)}
                placeholder={'{\n  "name": "暖色护眼",\n  "apiVersion": 1,\n  "css": ":root { --primary: #c2703f; }"\n}'}
              />
            </div>
            {importError && <div className="lb-form-error">{importError}</div>}
            <div className="lb-modal-actions">
              <button className="lb-btn" onClick={() => setImportOpen(false)}>
                取消
              </button>
              <button
                className="lb-btn lb-btn-primary"
                onClick={previewImport}
                disabled={!importText.trim()}
              >
                预览并导入
              </button>
            </div>
          </div>
        </div>
      )}

      {exportOpen && (
        <div
          className="lb-modal"
          role="dialog"
          aria-modal="true"
          aria-label="导出主题包"
          onClick={() => setExportOpen(false)}
        >
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>导出主题包</strong>
              <button className="lb-btn lb-btn-ghost" onClick={() => setExportOpen(false)}>
                关闭
              </button>
            </div>
            <p className="lb-hint">把当前自定义样式打包成 JSON，复制后发给别人。</p>
            <label className="lb-field">
              <span>主题名称</span>
              <input
                className="lb-input"
                value={exportName}
                onChange={(event) => setExportName(event.target.value)}
                placeholder="例如：暖色护眼"
              />
            </label>
            <label className="lb-field">
              <span>作者（可选）</span>
              <input
                className="lb-input"
                value={exportAuthor}
                onChange={(event) => setExportAuthor(event.target.value)}
                placeholder="留空则不写入作者"
              />
            </label>
            <label className="lb-field">
              <span>简介（可选）</span>
              <textarea
                className="lb-input lb-textarea"
                value={exportDescription}
                onChange={(event) => setExportDescription(event.target.value)}
                placeholder="一句话说明这套主题的特点"
              />
            </label>
            {exportNotice && <div className="lb-card-muted">{exportNotice}</div>}
            {exportError && <div className="lb-form-error">{exportError}</div>}
            <div className="lb-modal-actions">
              <button className="lb-btn" onClick={() => setExportOpen(false)}>
                关闭
              </button>
              <button className="lb-btn lb-btn-primary" onClick={() => void copyExport()}>
                复制到剪贴板
              </button>
            </div>
          </div>
        </div>
      )}

      {pending && (
        <CssPreviewOverlay
          initialCss={pending.css}
          onApply={applyPending}
          onClose={() => setPending(null)}
        />
      )}
    </>
  )
}
