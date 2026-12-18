import { useState, type ReactNode } from 'react'
import { HintTip } from './settings/HintTip'

/**
 * 可展开 / 折叠的卡片。
 *
 * 默认折叠，折叠时不挂载内容——内部面板因此不会在收起状态发起桥调用。
 */
export function CollapsibleCard({
  title,
  hint,
  defaultOpen = false,
  children,
}: {
  title: ReactNode
  hint?: string
  defaultOpen?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)

  return (
    <section className={open ? 'lb-fold-card lb-fold-open' : 'lb-fold-card'}>
      <div className="lb-fold-head">
        <button
          type="button"
          className="lb-fold-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="lb-fold-title">{title}</span>
          <span className="lb-fold-arrow" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
        </button>
        {hint && <HintTip text={hint} />}
      </div>
      {open && <div className="lb-fold-body">{children}</div>}
    </section>
  )
}
