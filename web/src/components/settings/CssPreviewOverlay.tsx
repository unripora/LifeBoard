import { useEffect, useRef, useState } from 'react'
import { applyCustomCss, CUSTOM_CSS_MAX, useAppearance } from '../../store/appearance'
import { PREVIEW_CATEGORIES, PreviewCatalog, type PreviewCategory } from './CssPreviewSamples'
import { estimateCssCost, formatBytes, type CssCostEstimate } from './cssCost'

/**
 * 样式预览遮罩。
 *
 * 全屏遮罩盖住应用，中间是只读预览舞台（`inert` 挡掉点击与 Tab 焦点），
 * 底部抽屉是唯一可交互区域。草稿实时生效但**不落盘**，取消或关闭即恢复
 * 已保存样式，「应用」才写入设置。
 */
export function CssPreviewOverlay({
  initialCss,
  onApply,
  onClose,
}: {
  initialCss: string
  /** 确认时回传草稿；普通编辑写入自定义样式，导入主题包时写入主题 */
  onApply: (css: string) => void
  onClose: () => void
}) {
  const error = useAppearance((s) => s.error)
  const clearError = useAppearance((s) => s.clearError)

  const [draft, setDraft] = useState(initialCss)
  const [category, setCategory] = useState<PreviewCategory>('overview')
  const [cost, setCost] = useState<CssCostEstimate | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const tooLong = draft.length > CUSTOM_CSS_MAX

  // 实时预览：稍作延迟再写入，避免每次按键都重排预览
  useEffect(() => {
    const timer = window.setTimeout(() => applyCustomCss(draft), 120)
    return () => window.clearTimeout(timer)
  }, [draft])

  // 离屏开销估算：等样式应用完再量尺寸，结果只用于比较量级。
  // 统计整页而不是预览舞台：舞台只有几张示例卡，与真实面板差一个量级
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setCost(estimateCssCost(document.body))
    }, 420)
    return () => window.clearTimeout(timer)
  }, [draft, category])

  // 关闭时撤掉草稿，恢复已保存样式
  useEffect(() => {
    return () => applyCustomCss(useAppearance.getState().customCss)
  }, [])

  // React 18 的 JSX 类型还不认 inert，直接落到 DOM 上：
  // 预览内容因此不可点击、不可聚焦，满足「遮罩内不能操作」。
  useEffect(() => {
    stageRef.current?.setAttribute('inert', '')
  }, [])

  const save = () => {
    clearError()
    onApply(draft)
    onClose()
  }

  return (
    <div className="lb-pv" role="dialog" aria-modal="true" aria-label="样式预览">
      <div className="lb-pv-head">
        <span className="lb-pv-title">样式预览</span>
        <div className="lb-pv-tabs">
          {PREVIEW_CATEGORIES.map((item) => (
            <button
              key={item.id}
              className={category === item.id ? 'lb-pv-tab lb-pv-tab-active' : 'lb-pv-tab'}
              onClick={() => setCategory(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <span className="lb-pv-badge">预览中 · 不可操作</span>
        <button className="lb-pv-btn" onClick={onClose}>
          取消
        </button>
        <button className="lb-pv-btn lb-pv-btn-primary" onClick={save} disabled={tooLong}>
          应用
        </button>
      </div>

      <div className="lb-pv-stagewrap">
        <div className="lb-pv-stage" ref={stageRef}>
          <PreviewCatalog category={category} />
        </div>
      </div>

      <div className="lb-pv-drawer">
        <div className="lb-pv-drawer-head">
          <span>自定义 CSS</span>
          {cost && (
            <span
              className="lb-pv-count"
              title={`整页估算：滤镜纹理 ${formatBytes(cost.bytes)}（毛玻璃 ${cost.backdropLayers} 层、滤镜 ${cost.filterLayers} 层），另有阴影 ${cost.shadowLayers} 层、半透明 ${cost.opacityLayers} 层。用于比较写法，不是真实 GPU 占用`}
            >
              整页离屏层 {cost.layers} · 模糊纹理 {formatBytes(cost.bytes)}
              {cost.shadowLayers > 0 && ` · 阴影 ${cost.shadowLayers}`}
            </span>
          )}
          <span className="lb-pv-count">
            {draft.length} / {CUSTOM_CSS_MAX}
            {tooLong && '（超出上限，无法应用）'}
          </span>
        </div>
        <textarea
          className="lb-pv-textarea"
          value={draft}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={`/* 示例：圆角更小、主色更亮 */\n.lb-btn {\n  border-radius: 6px;\n}\n\n:root {\n  --primary: #4f8cff;\n}`}
        />
        {error && <div className="lb-pv-error">{error}</div>}
      </div>
    </div>
  )
}
