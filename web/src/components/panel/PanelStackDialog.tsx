/** 各叠组小菜单（非模态、无遮罩）与成员管理（移出单张；最后不足两张自动散叠由持久化模型清理）。 */
import { useEffect, useRef, useState } from 'react'
import { STACK_DIALOG_TEXT, stackDialogHandle } from './panelStackDialogText'

export interface StackDialogMember {
  id: string
  title: string
  type?: string
}
export { STACK_DIALOG_TEXT, stackDialogHandle } from './panelStackDialogText'

export function PanelStackMenu({
  label,
  x,
  y,
  onEdit,
  onClose,
}: {
  label: string
  x: number
  y: number
  onEdit: () => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const onEditRef = useRef(onEdit)
  onEditRef.current = onEdit
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onDown = (event: Event) => {
      if (!el.contains(event.target as Node)) onCloseRef.current()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCloseRef.current() }
    }
    const timer = window.setTimeout(() => document.addEventListener('pointerdown', onDown, true), 80)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [])
  return (
    <div
      ref={ref}
      className="lb-stack-menu"
      role="menu"
      aria-label={label}
      style={{
        left: Math.max(8, Math.min(x, document.documentElement.clientWidth - 158)),
        top: Math.max(8, Math.min(y - 46, document.documentElement.clientHeight - 54)),
      }}
    >
      <button type="button" role="menuitem" autoFocus className="lb-menu-item" onClick={() => onEditRef.current()}>
        编辑卡片组
      </button>
    </div>
  )
}

export function PanelStackDialog({
  members,
  onDetach,
  onClose,
  notice,
}: {
  members: StackDialogMember[]
  onDetach: (cardId: string) => void
  notice?: string | null
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const onDetachRef = useRef(onDetach)
  onDetachRef.current = onDetach
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  // 两张卡的组一旦移出任一张就只剩一张，必然散叠。必须先显式确认，
  // 不能在打开管理或浏览成员时让按钮把整组都撤出叠放。
  const [confirmDissolve, setConfirmDissolve] = useState(false)
  useEffect(() => { setConfirmDissolve(false) }, [members.length])
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    ref.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCloseRef.current() }
    }
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('keydown', onKey, true); previous?.focus?.() }
  }, [])
  return (
    <div className="lb-modal lb-stack-dialog-backdrop" role="presentation" onClick={() => onCloseRef.current()}>
      <div
        ref={ref}
        className="lb-modal-card lb-stack-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="管理叠放卡片"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="lb-modal-head">
          <strong>叠放组 · {members.length} 张</strong>
          <button type="button" className="lb-btn lb-btn-ghost" aria-label={STACK_DIALOG_TEXT.close} onClick={() => onCloseRef.current()}>×</button>
        </div>
        <div className="lb-stack-dialog-hint">
          {members.length > 2
            ? '移出后卡片仍在本页签，并保留原来的网格位置。'
            : '打开管理不会改动卡片。拆散后 2 张都恢复为单独卡片，并保留各自的网格位置。'}
        </div>
        {notice && <div className="lb-stack-dialog-hint" role="status">{notice}</div>}
        <ul className="lb-stack-dialog-list">
          {members.map((member, index) => (
            <li key={member.id}>
              <span>{member.title}</span>
              <span className="lb-stack-dialog-pos">{index === 0 ? '当前顶卡' : '叠内卡片'}</span>
              {members.length > 2 && (
                <button type="button" className="lb-btn lb-btn-mini" onClick={(event) => { event.stopPropagation(); onDetachRef.current(member.id) }} aria-label={stackDialogHandle(member.title, members.length)}>
                  {STACK_DIALOG_TEXT.detach}
                </button>
              )}
            </li>
          ))}
        </ul>
        <div className="lb-stack-dialog-actions">
          {members.length === 2 && (
            <button
              type="button"
              className="lb-btn lb-btn-mini"
              data-confirm-dissolve={confirmDissolve ? 'true' : 'false'}
              onClick={(event) => {
                event.stopPropagation()
                if (!confirmDissolve) { setConfirmDissolve(true); return }
                onDetachRef.current(members[0].id)
              }}
            >
              {confirmDissolve ? '确认拆散？2 张都恢复单卡' : '拆散叠组（2 张恢复单卡）'}
            </button>
          )}
          <button type="button" className="lb-btn lb-btn-mini" onClick={() => onCloseRef.current()}>{STACK_DIALOG_TEXT.done}</button>
        </div>
      </div>
    </div>
  )
}
