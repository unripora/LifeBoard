import { useState, type ChangeEvent } from 'react'
import { bridge } from '../../bridge'
import { useAppearance } from '../../store/appearance'
import {
  packMeta,
  parseThemePack,
  serializeThemePack,
  THEME_PACK_API_VERSION,
  type ThemePack,
} from '../../theme/themePack'
import { CssPreviewOverlay } from './CssPreviewOverlay'
import { HintTip } from './HintTip'

const IMPORT_FILE_MAX_BYTES = 4 * 1024 * 1024

/**
 * 浏览器/桌面壳的文件导出兜底：生成 Blob 再触发下载。
 *
 * Android 壳走 `text.export` 的系统分享面板；这里只覆盖没有该桥的环境。
 */
function downloadTextFile(fileName: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/**
 * 主题文件导入 / 导出。
 *
 * 主题是一份可直接编辑的 `.css` 文件（元信息写在顶部注释块里），旧版 JSON
 * 主题包仍可导入。主题与自定义样式共用 `custom_css`：导入只负责把文件里的
 * CSS 写进去，元信息单独存 `theme_pack`。导入前强制走一次预览，避免直接覆盖后界面不可用。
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
  const [importFileName, setImportFileName] = useState<string | null>(null)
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
    setImportFileName(null)
    setImportOpen(true)
  }

  /** 读主题文件；大小限制只防误选大文件，正常主题文件远小于 4 MB */
  async function pickImportFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    // 清空 value：再次选择同一个文件也能触发 change
    event.target.value = ''
    if (!file) return
    setImportError(null)
    setImportFileName(file.name)
    setImportText('')
    if (file.size > IMPORT_FILE_MAX_BYTES) {
      setImportError('文件过大，请选择 LifeBoard 主题文件（.css，或旧版 .json）')
      return
    }
    try {
      setImportText(await file.text())
    } catch (error) {
      setImportError(`读取文件失败：${error instanceof Error ? error.message : String(error)}`)
    }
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
    // 没有元信息注释块的 CSS 用文件名当主题名
    const fallbackName = importFileName ? importFileName.replace(/\.[^.]+$/, '') : undefined
    const result = parseThemePack(importText, fallbackName)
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
    setImportFileName(null)
  }

  function undoImport() {
    if (!themeBackup) return
    setCustomCss(themeBackup.css)
    setThemePack(themeBackup.pack)
    setThemeBackup(null)
  }

  async function exportToFile() {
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
    const content = serializeThemePack(pack)
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\..+$/, '')
      .replace('T', '-')
    const fileName = `lifeboard-theme-${stamp}.css`
    const mimeType = 'text/css; charset=utf-8'
    // 优先交给平台保存/分享：主题文件可能远大于剪贴板能承载的长度
    try {
      const ok = await bridge.call('text.export', {
        fileName,
        mimeType,
        content,
      })
      setExportNotice(ok ? '已生成文件，可在系统面板里保存或分享' : '已取消导出')
      return
    } catch {
      // 浏览器调试或未实现该桥的环境：回退为直接下载
    }
    downloadTextFile(fileName, content, mimeType)
    setExportNotice('已开始下载主题文件')
  }

  return (
    <>
      <div className="lb-settings-block-head">
        <div className="lb-section-heading">主题文件</div>
        <HintTip text="主题是一份可直接编辑的 .css 文件，顶部注释块记录名称、作者、版本和简介，方便备份与分享。导入会覆盖当前自定义样式，但会先进入预览确认。" />
      </div>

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
            <p className="lb-hint">选择对方发来的主题文件（.css，兼容旧版 .json）。点「预览并导入」后先看效果，再决定应用。</p>
            <div className="lb-field">
              <div className="lb-row">
                <label className="lb-btn">
                  选择文件
                  <input
                    type="file"
                    accept=".css,.json,text/css,application/json"
                    onChange={(event) => void pickImportFile(event)}
                    style={{ display: 'none' }}
                  />
                </label>
                <span className="lb-hint">{importFileName ?? '未选择文件'}</span>
              </div>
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
            <p className="lb-hint">把当前自定义样式导出成 .css 主题文件，顶部注释会记录名称、作者与简介，保存或分享给别人。</p>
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
              <button className="lb-btn lb-btn-primary" onClick={() => void exportToFile()}>
                导出文件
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
