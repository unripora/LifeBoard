import { useState } from 'react'

/**
 * 注释性文字的问号入口。
 *
 * 桌面鼠标悬浮用 `title` 直接显示；手机没有 hover，点问号展开同一段文字。
 * 用于把长说明从正文里收走，让标题与操作项之间保持干净的间距。
 */
export function HintTip({ text }: { text: string }) {
  const [open, setOpen] = useState(false)

  return (
    <span className="lb-hinttip">
      <button
        type="button"
        className="lb-hinttip-mark"
        title={text}
        aria-label={text}
        aria-expanded={open}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          setOpen((value) => !value)
        }}
      >
        ?
      </button>
      {open && (
        <span className="lb-hinttip-body" role="note">
          {text}
        </span>
      )}
    </span>
  )
}
