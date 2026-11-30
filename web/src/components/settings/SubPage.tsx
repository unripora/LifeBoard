import type { ReactNode } from 'react'

/**
 * 设置子页外壳（M5d）：一行「‹ 返回 + 标题」，下面是内容。
 *
 * 与 Compose `SubPageScaffold` 同构：关于与日志不属于用户长期停留的地方，
 * 用页内子页而不是往顶部导航里加页签。
 */
export function SubPage({
  title,
  onBack,
  children,
}: {
  title: string
  onBack: () => void
  children: ReactNode
}) {
  return (
    <div className="lb-subpage">
      <div className="lb-subpage-head">
        <button className="lb-btn lb-btn-ghost" onClick={onBack}>
          ‹ 返回
        </button>
        <span className="lb-subpage-title">{title}</span>
      </div>
      {children}
    </div>
  )
}
