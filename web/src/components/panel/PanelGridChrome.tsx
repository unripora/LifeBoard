/** 网格页签顶部工具条与编辑说明（不包含任何布局状态机）。 */
import type { ReactNode } from 'react'

export function PanelGridChrome({
  total,
  hiddenCount,
  stackCount,
  editing,
  lockedByHeader = false,
  freeLayout,
  notice,
  error,
  controls,
  onToggleFree,
  onAdd,
  onToggleEdit,
}: {
  total: number
  hiddenCount: number
  stackCount: number
  editing: boolean
  /** 顶栏卡片正在编辑：面板工具条及操作按钮不响应。 */
  lockedByHeader?: boolean
  freeLayout: boolean | null
  notice: string | null
  error: string | null
  controls?: ReactNode
  onToggleFree: () => void
  onAdd: () => void
  onToggleEdit: () => void
}) {
  return (
    <>
      <div
        className="lb-panel-toolbar"
        data-locked-by={lockedByHeader ? 'header' : undefined}
        aria-disabled={lockedByHeader || undefined}
      >
        <span className="lb-card-muted">
          {total} 张卡片{hiddenCount > 0 ? ` · ${hiddenCount} 张已隐藏` : ''}{stackCount > 0 ? ` · ${stackCount} 叠` : ''}
        </span>
        <div className="lb-panel-toolbar-actions">
          {controls}
          {editing && (
            <button
              type="button"
              className="lb-btn"
              disabled={lockedByHeader}
              onClick={onToggleFree}
            >
              {freeLayout === true ? '改为自动排列' : '改为自由排列'}
            </button>
          )}
          {editing && (
            <button
              type="button"
              className="lb-btn lb-btn-primary"
              disabled={lockedByHeader}
              onClick={onAdd}
            >
              ＋ 添加卡片
            </button>
          )}
          <button
            type="button"
            className="lb-btn"
            disabled={lockedByHeader}
            onClick={onToggleEdit}
          >
            {editing ? '完成' : '编辑布局'}
          </button>
        </div>
      </div>

      {editing && !lockedByHeader && (
        <div className="lb-hint lb-mt-2" role="status">
          编辑提示：手指<strong>按住卡片约 0.1 秒</strong>即可拖起（鼠标直接拖），快速上下滑仍可滚动。拖动时实时预览：拖到同尺寸卡片中心会显示<strong>松手叠成几张</strong>，其他位置按网格实时让位；<strong>松手即落定</strong>。
        </div>
      )}
      {error && !lockedByHeader && <div className="lb-form-error lb-mt-2">{error}</div>}
      {notice && !lockedByHeader && <div className="lb-card-muted lb-mt-2" role="status">{notice}</div>}
    </>
  )
}
