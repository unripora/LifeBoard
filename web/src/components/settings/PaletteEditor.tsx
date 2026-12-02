import { useState } from 'react'
import { useAppearance } from '../../store/appearance'
import {
  isHexColor,
  normalizeHex,
  type PaletteColorKey,
  type PaletteMode,
} from '../../theme/palette'

const LABELS: Record<PaletteColorKey, string> = {
  primary: '主色',
  secondary: '辅助色',
  tertiary: '强调色',
  background: '页面背景',
  surface: '卡片表面',
  onSurface: '文字色',
  outline: '边框色',
  error: '错误色',
}

const CORE: PaletteColorKey[] = ['primary', 'secondary', 'tertiary', 'background', 'surface']
const ADVANCED: PaletteColorKey[] = ['onSurface', 'outline', 'error']

/**
 * 自定义配色编辑器。
 *
 * 只让用户选 8 个基础色，其余令牌（对比文字、容器、次级文字、边框、
 * 图表系列色）由 palette.ts 派生。浅色/深色分开设置。
 */
export function PaletteEditor() {
  const enabled = useAppearance((s) => s.customPaletteEnabled)
  const palette = useAppearance((s) => s.customPalette)
  const setEnabled = useAppearance((s) => s.setCustomPaletteEnabled)
  const setColor = useAppearance((s) => s.setPaletteColor)
  const reset = useAppearance((s) => s.resetCustomPalette)
  const copyLightToDark = useAppearance((s) => s.copyLightPaletteToDark)

  const [mode, setMode] = useState<PaletteMode>('light')
  const colors = palette[mode]

  return (
    <>
      <div className="lb-settings-switchrow">
        <div className="lb-stack-xs">
          <span>使用自定义配色</span>
          <span className="lb-hint">
            {enabled
              ? '下面的颜色会覆盖默认令牌，图表也会跟着变'
              : '关闭时使用默认配色；自定义 CSS 里的颜色仍然可以覆盖'}
          </span>
        </div>
        <button
          className={enabled ? 'lb-switch lb-switch-on' : 'lb-switch'}
          onClick={() => setEnabled(!enabled)}
          aria-label={enabled ? '关闭自定义配色' : '开启自定义配色'}
        >
          <span />
        </button>
      </div>

      {enabled && (
        <>
          <div className="lb-row lb-mt-3">
            <button
              className={mode === 'light' ? 'lb-btn lb-btn-primary lb-btn-pill' : 'lb-btn lb-btn-pill'}
              onClick={() => setMode('light')}
            >
              浅色
            </button>
            <button
              className={mode === 'dark' ? 'lb-btn lb-btn-primary lb-btn-pill' : 'lb-btn lb-btn-pill'}
              onClick={() => setMode('dark')}
            >
              深色
            </button>
          </div>

          <div className="lb-palette-grid lb-mt-3">
            {CORE.map((key) => (
              <ColorField
                key={key}
                label={LABELS[key]}
                value={colors[key]}
                onChange={(value) => setColor(mode, key, value)}
              />
            ))}
          </div>

          <details className="lb-mt-3">
            <summary className="lb-hint">高级颜色（文字 / 边框 / 错误）</summary>
            <div className="lb-palette-grid lb-mt-2">
              {ADVANCED.map((key) => (
                <ColorField
                  key={key}
                  label={LABELS[key]}
                  value={colors[key]}
                  onChange={(value) => setColor(mode, key, value)}
                />
              ))}
            </div>
          </details>

          <div className="lb-row lb-mt-3">
            <button className="lb-btn" onClick={copyLightToDark}>
              浅色复制到深色
            </button>
            <button className="lb-btn" onClick={reset}>
              恢复默认配色
            </button>
          </div>
        </>
      )}
    </>
  )
}

function ColorField({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <label className="lb-palette-field">
      <span>{label}</span>
      <span className="lb-palette-input">
        <input
          type="color"
          value={value}
          onChange={(event) => {
            const next = event.target.value
            if (isHexColor(next)) onChange(normalizeHex(next))
          }}
          aria-label={label}
        />
        <code>{value}</code>
      </span>
    </label>
  )
}
