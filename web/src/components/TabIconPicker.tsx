import { useRef, useState } from 'react'
import { ICON_NAMES, type IconName } from './iconGlyphs'
import { IconRefView } from './Icon'
import { TABLER_ICONS } from './iconLibrary'

// 手写 glyph 里 logo 与窗口按钮不适合做页签图标；Tabler 图标全部可选
const BUILTIN_TAB_ICONS: IconName[] = [
  ...ICON_NAMES.filter((name) => name !== 'logo' && !name.startsWith('win-')),
  ...(Object.keys(TABLER_ICONS) as IconName[]),
]

const MAX_SVG_BYTES = 32 * 1024

/** 把 SVG 文本转成 base64 data URI；校验失败返回 null */
export function validateSvgToDataUri(raw: string): string | null {
  const text = raw.trim()
  if (!/^<svg[\s>]/i.test(text) || !/<\/svg>/i.test(text)) return null
  // 拒绝脚本、外部引用与事件处理器；mask 渲染虽不执行脚本，仍不让脏内容进库
  if (/<script/i.test(text)) return null
  if (/<foreignObject/i.test(text)) return null
  if (/\son[a-z]+\s*=/i.test(text)) return null
  if (/(?:xlink:)?href\s*=\s*["']https?:/i.test(text)) return null
  if (/url\(\s*['"]?https?:/i.test(text)) return null

  let document: Document
  try {
    document = new DOMParser().parseFromString(text, 'image/svg+xml')
  } catch {
    return null
  }
  if (document.querySelector('parsererror')) return null
  const svg = document.documentElement
  if (!svg || svg.tagName.toLowerCase() !== 'svg') return null
  if (!svg.getAttribute('xmlns')) svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', '0 0 24 24')
  const serialized = new XMLSerializer().serializeToString(svg)
  return `data:image/svg+xml;base64,${toBase64(serialized)}`
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/**
 * 页签图标选择器。
 *
 * 内置图标统一用 `builtin:<name>`；导入 SVG 存 base64 data URI，
 * 以 mask 渲染成单色，跟随主题/用户 CSS。
 */
export function TabIconPicker({
  title,
  value,
  onChange,
  onClose,
}: {
  title: string
  value: string | null
  onChange: (icon: string | null) => void
  onClose: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  const keyword = query.trim().toLowerCase()
  const shownIcons = keyword
    ? BUILTIN_TAB_ICONS.filter((name) => name.includes(keyword))
    : BUILTIN_TAB_ICONS

  async function handleFile(file: File | undefined) {
    if (!file) return
    setError(null)
    if (file.size > MAX_SVG_BYTES) {
      setError('SVG 不能超过 32KB')
      return
    }
    const text = await file.text()
    const dataUri = validateSvgToDataUri(text)
    if (!dataUri) {
      setError('SVG 解析失败，或包含脚本、外部引用与事件属性')
      return
    }
    onChange(dataUri)
    onClose()
  }

  return (
    <div className="lb-modal" role="dialog" aria-modal="true" aria-label={`${title}图标`}>
      <div className="lb-modal-card lb-icon-picker" onClick={(event) => event.stopPropagation()}>
        <div className="lb-modal-head">
          <strong>{title}图标</strong>
          <button className="lb-btn" onClick={onClose}>
            关闭
          </button>
        </div>

        <input
          className="lb-input lb-icon-picker-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索图标名称，如 heart、cloud、chart"
          aria-label="搜索图标"
        />

        <div className="lb-icon-picker-grid" role="group" aria-label="内置图标">
          {shownIcons.map((name) => (
            <button
              key={name}
              type="button"
              className={
                value === `builtin:${name}`
                  ? 'lb-icon-picker-item lb-icon-picker-item-active'
                  : 'lb-icon-picker-item'
              }
              title={name}
              aria-label={name}
              onClick={() => {
                onChange(`builtin:${name}`)
                onClose()
              }}
            >
              <IconRefView value={`builtin:${name}`} size={20} />
            </button>
          ))}
          {shownIcons.length === 0 && <span className="lb-hint">没有匹配的图标</span>}
        </div>

        <div className="lb-row lb-mt-2">
          <button className="lb-btn" onClick={() => onChange(null)}>
            清除图标
          </button>
          <button className="lb-btn lb-btn-primary" onClick={() => fileRef.current?.click()}>
            导入 SVG
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".svg,image/svg+xml"
            style={{ display: 'none' }}
            onChange={(event) => {
              void handleFile(event.target.files?.[0])
              event.target.value = ''
            }}
          />
        </div>

        {error && <div className="lb-form-error">{error}</div>}
        <div className="lb-modal-hint">
          导入的 SVG 会按主题色单色显示；只支持 32KB 以内的静态 SVG。
        </div>
      </div>
    </div>
  )
}
